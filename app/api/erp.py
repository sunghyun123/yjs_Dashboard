# app/api/erp.py
import logging
import re
from datetime import date
from typing import Any, Dict, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query

from app.core.auth import require_session
from app.core.config import settings
from app.db.deps import get_monthly_progress_repo
from app.db.repos.monthly_progress import MonthlyProgressRepository

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/erp", tags=["ERP"])


def _as_int(value: Any) -> int:
    # ERP가 숫자를 문자열/실수로 보내도 타일이 깨지지 않게 정수로 강제, 실패 시 0
    try:
        return int(round(float(value)))
    except (TypeError, ValueError):
        return 0


def _as_str(value: Any) -> str:
    return str(value).strip() if value is not None else ""


def _as_list(value: Any) -> list:
    return value if isinstance(value, list) else []


def _as_day_list(value: Any) -> list:
    # 화면에 '일'로 찍히는 값이라 1~31 밖은 아예 버린다(표기가 깨지느니 안 보이는 편이 낫다)
    out = []
    for item in _as_list(value):
        try:
            day = int(item)
        except (TypeError, ValueError):
            continue
        if 1 <= day <= 31:
            out.append(day)
    return out


def _as_day(value: Any) -> Optional[int]:
    # 정산 행의 '일' 하나 — 1~31 밖이거나 숫자가 아니면 None(표기가 깨지느니 비워 둔다)
    days = _as_day_list([value])
    return days[0] if days else None


_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
_MONTH_RE = re.compile(r"\d{4}-(0[1-9]|1[0-2])")
_YEAR_RE = re.compile(r"\d{4}")


def _as_date(value: Any) -> Optional[str]:
    # 'YYYY-MM-DD' 모양만 통과 — 화면에 찍히는 값이라 태그로 해석될 문자열이 들어올 자리를 남기지 않는다
    s = _as_str(value)
    return s if _DATE_RE.fullmatch(s) else None


def _as_date_list(value: Any) -> list:
    return [d for d in (_as_date(item) for item in _as_list(value)) if d]


def _as_month(value: Any) -> Optional[str]:
    # 목표 행을 고르는 열쇠('YYYY-MM')로 쓰인다 — 모양이 틀리면 None(화면은 달력 월로 돌아간다)
    s = _as_str(value)
    return s if _MONTH_RE.fullmatch(s) else None


def _construction_managers(item: Dict[str, Any], amount: int) -> Optional[list]:
    """
    시공 행의 담당별(2026-10-29). 시공 담당은 ERP 공사이력.담당공무_id 한 곳에서 정하고, 대시보드는 그 나눔을 그대로 쓴다.
    없으면(옛 ERP) None — home.js 가 그 행만 옛 규칙(목표 행 → 계획외 지정)으로 나눈다.
    담당별 합이 공사 금액과 다르면 그 행의 담당별만 버린다(None): 담당자 칸의 합이 도넛과 어긋나는 것보다
    옛 규칙으로 나누는 쪽이 낫고, 섹션 전체를 버리면 도넛까지 대체값으로 떨어진다.
    """
    raw = item.get("담당별")
    if not isinstance(raw, list):
        return None
    managers = [
        {
            "name": _as_str(m.get("담당")),  # '' = 담당 미지정
            "amountThousand": _as_int(m.get("금액천원")),
            "dates": _as_date_list(m.get("날짜")),
            "nightDates": _as_date_list(m.get("야간날짜")),
        }
        for m in raw
        if isinstance(m, dict)
    ]
    if len(managers) != len(raw) or sum(m["amountThousand"] for m in managers) != amount:
        logger.warning("ERP KPI split.construction %s: 담당별이 공사 금액과 맞지 않아 버린다", _as_str(item.get("지중no")))
        return None
    return managers


def _construction_row(item: Dict[str, Any]) -> Dict[str, Any]:
    amount = _as_int(item.get("금액천원"))
    return {
        "jijungNo": _as_str(item.get("지중no")),
        "name": _as_str(item.get("공사명")),
        "amountThousand": amount,
        "days": _as_day_list(item.get("일자")),
        "nightDays": _as_day_list(item.get("야간일자")),
        # 옛 ERP(금요일 기준, ~2026-11-16)는 split 이 달을 넘나들어 '일'만으로는 달을 몰랐다 — 전체 날짜를 같이 받는다
        "dates": _as_date_list(item.get("날짜")),
        "nightDates": _as_date_list(item.get("야간날짜")),
        # 허용목록이라 이 줄이 없으면 ERP 가 보낸 담당별이 브라우저에 도착하지 않는다
        "managers": _construction_managers(item, amount),
    }


def _settlement_row(item: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "jijungNo": _as_str(item.get("지중no")),
        "name": _as_str(item.get("공사명")),
        "kind": _as_str(item.get("구분")),
        "day": _as_day(item.get("일")),
        "date": _as_date(item.get("날짜")),
        "amountThousand": _as_int(item.get("금액천원")),
        # 정산 담당(2026-10-29) = ERP 수주.정산담당자_id. '' = 정산 미지정, None = 옛 ERP(칸 없음 → home.js 가 옛 규칙으로 나눔).
        # 허용목록이라 이 줄이 없으면 ERP 가 보낸 담당이 브라우저에 도착하지 않는다
        "manager": _as_str(item.get("담당")) if "담당" in item else None,
    }


def _normalize_section(raw: Any, to_row, label: str) -> Optional[Dict[str, Any]]:
    """
    '행 목록 + 합계' 한 섹션을 방어적으로 재포장한다 (breakdown · split.construction · split.settlement 공통).

    ⚠️ 이 섹션들의 존재 이유가 "표의 합계 == 화면의 숫자"이므로, 재포장 과정에서 행이
       한 줄이라도 유실되면 그 순간 표는 조용히 틀린 표가 된다. 그래서 총액을 ERP가
       보낸 값으로 믿지 않고 **재포장된 행들을 직접 더해서** 만들고, ERP가 말한 총액과
       다르면 섹션을 통째로 버린다(None). 모자란 표를 보여주느니 없는 게 낫다.
    """
    if not isinstance(raw, dict):
        return None
    rows_raw = _as_list(raw.get("rows"))
    rows = [to_row(item) for item in rows_raw if isinstance(item, dict)]
    if len(rows) != len(rows_raw):
        logger.warning("ERP KPI %s: %d개 행 중 %d개만 읽혀 버린다", label, len(rows_raw), len(rows))
        return None

    total = sum(row["amountThousand"] for row in rows)
    reported = raw.get("totalThousand")
    if reported is not None and _as_int(reported) != total:
        logger.warning("ERP KPI %s 합계 불일치(ERP %s / 행 합 %s) — 버린다", label, reported, total)
        return None
    return {"rows": rows, "totalThousand": total}


def _normalize_breakdown(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    # 기존 칸(시공 + 준공 보정). 대시보드가 split 으로 옮겨간 뒤에도 옛 화면 호환을 위해 남겨 둔다
    return _normalize_section(payload.get("breakdown"), _construction_row, "breakdown")


def _normalize_split(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """
    시공 실적 / 정산 분리 (2026-09-28). 섹션마다 따로 판정한다 — 정산이 깨졌다고 시공(도넛)까지 버리지 않는다.
    split 자체가 없으면(옛 ERP) None. home.js 는 그때 monthlyRevenue 로 대신 채우지 않고 대체값 경로로 간다.

    month/from/to (2026-10-23): split 의 기간(2026-11-17부터 달력 월, 그 전엔 금요일 기준 주차의 달 — ERP 공무 화면과 같은 규칙).
    home.js 는 month 로 그 달의 목표 행을 불러온다 — 실적과 목표가 같은 달을 보게. 옛 ERP 면 None(달력 월로 동작).
    """
    raw = payload.get("split")
    if not isinstance(raw, dict):
        return None
    return {
        "month": _as_month(raw.get("month")),
        "from": _as_date(raw.get("from")),
        "to": _as_date(raw.get("to")),
        "construction": _normalize_section(raw.get("construction"), _construction_row, "split.construction"),
        "settlement": _normalize_section(raw.get("settlement"), _settlement_row, "split.settlement"),
    }


def _normalize_monthly_kpi(payload: Dict[str, Any]) -> Dict[str, Any]:
    amounts = payload.get("amounts") if isinstance(payload.get("amounts"), dict) else {}
    formatted = payload.get("formatted") if isinstance(payload.get("formatted"), dict) else {}

    return {
        "status": "success",
        "label": payload.get("label") or "",
        "amounts": {
            "monthlyRevenue": amounts.get("monthlyRevenue"),
            "monthlyInput": amounts.get("monthlyInput"),
            "monthlyProfit": amounts.get("monthlyProfit"),
        },
        "formatted": {
            "monthlyRevenue": formatted.get("monthlyRevenue") or "",
            "monthlyInput": formatted.get("monthlyInput") or "",
            "monthlyProfit": formatted.get("monthlyProfit") or "",
        },
        # 구버전 ERP(브레이크다운 배포 전)는 이 키가 없다 → None, 화면은 기존 동작 그대로
        "breakdown": _normalize_breakdown(payload),
        # 허용목록 방식이라 여기 적지 않은 칸은 브라우저에 도착하지 않는다 — split 을 추가하면 이 줄도 필요하다
        "split": _normalize_split(payload),
        "updatedAt": payload.get("updatedAt") or "",
    }


class _ErpContractError(ValueError):
    """ERP 가 200 으로 답했지만 약속한 모양이 아니다 — 화면엔 실패로 보여야 한다(503)."""


def _normalize_month_kpi(payload: Dict[str, Any], month: str) -> Dict[str, Any]:
    """
    ?month= 응답 { month, split } 전용 (2026-11-10, PR-3).
    _normalize_monthly_kpi 를 쓰지 않는다: 그 함수는 '이번 달' 칸(amounts·updatedAt)을 빈 값으로 붙여 보내고,
    home.js 는 빈 updatedAt 을 대체값 날짜(2026-06-18)로 그린다 — 지난 달 표에 6월 날짜가 에러 없이 찍힌다.
    요청한 달과 다른 달이 오면 계약 위반으로 본다(그대로 그리면 '10월' 제목 아래 9월 숫자).
    """
    if payload.get("month") != month:
        raise _ErpContractError(f"ERP month 응답이 요청({month})과 다르다")
    split = _check_month_split(payload.get("split"), month)
    return {"status": "success", "month": month, "split": split}


def _check_month_split(raw: Any, month: str) -> Dict[str, Any]:
    """한 달치 split 을 정규화하고 계약을 검사한다 — month 경로와 year 경로가 같은 검사를 쓴다."""
    split = _normalize_split({"split": raw})
    if split is None or split.get("month") != month:
        raise _ErpContractError(f"ERP split 이 요청한 달({month})과 다르다")
    # 시공 칸이 없으면 화면은 어차피 실패를 그린다 — 200 으로 빈 칸을 보내지 않고 계약 위반으로 본다
    if split.get("construction") is None:
        raise _ErpContractError(f"ERP split({month})에 시공 칸이 없다")
    return split


# 허용목록 — 여기 적지 않은 상태 값은 브라우저에 가지 않는다(계약 위반 503)
_YEAR_MONTH_STATES = ("완료", "진행중", "미래")


def _normalize_year_kpi(payload: Dict[str, Any], year: str) -> Dict[str, Any]:
    """
    ?year= 응답 { year, months[12] } 전용 (2026-11-13, 연간 PR-4).

    미래 달의 split: null 은 'ERP 가 약속한 빈 칸'이고, 계산 실패는 ERP 가 500 으로 알린다(→ 503).
    둘을 섞지 않는다 — 완료·진행 달에 null 이 오면 그건 약속이 아니라 고장이므로 통째로 503.
    한 달이라도 어긋나면 12달 전체를 버린다: 몇 달만 비어 있는 표는 '그 달 실적 0'과 구분되지 않는다.
    """
    if str(payload.get("year")) != year:
        raise _ErpContractError(f"ERP year 응답이 요청({year})과 다르다")
    raw_months = payload.get("months")
    if not isinstance(raw_months, list) or len(raw_months) != 12:
        raise _ErpContractError(f"ERP year 응답({year})의 months 가 12개가 아니다")

    months = []
    for i, item in enumerate(raw_months):
        month = f"{year}-{i + 1:02d}"
        if not isinstance(item, dict) or item.get("month") != month:
            raise _ErpContractError(f"ERP year 응답 {i + 1}번째가 {month} 가 아니다")
        state = item.get("상태")
        if state not in _YEAR_MONTH_STATES:
            raise _ErpContractError(f"ERP year 응답 {month} 상태 '{state}' 를 모른다")
        if state == "미래":
            if item.get("split") is not None:
                raise _ErpContractError(f"ERP year 응답 {month} 은 미래인데 split 이 있다")
            split = None
        else:
            split = _check_month_split(item.get("split"), month)
        months.append({"month": month, "상태": state, "split": split})
    return {"status": "success", "year": year, "months": months}


def _erp_error_text(response: "httpx.Response") -> str:
    try:
        body = response.json()
    except ValueError:
        return "ERP 가 요청한 기간을 거절했습니다."
    if isinstance(body, dict) and isinstance(body.get("error"), str) and body["error"].strip():
        return body["error"].strip()
    return "ERP 가 요청한 기간을 거절했습니다."


@router.get("/monthly-kpi")
async def get_monthly_kpi(month: str = "", year: str = "", _session=Depends(require_session)):
    # 셋 중 하나: 비면 이번 달(기존 응답) / month 면 그 달의 { status, month, split } / year 면 1~12월
    month = (month or "").strip()
    year = (year or "").strip()
    if month and year:
        raise HTTPException(status_code=400, detail="month 와 year 는 함께 쓸 수 없습니다.")
    # ERP 가 다시 검사하지만, 모양이 틀린 값은 ERP 를 부르기 전에 돌려보낸다(fullmatch — _as_month 와 같은 규칙)
    if month and not _MONTH_RE.fullmatch(month):
        raise HTTPException(status_code=400, detail="month 는 YYYY-MM 형식이어야 합니다.")
    if year and not _YEAR_RE.fullmatch(year):
        raise HTTPException(status_code=400, detail="year 는 YYYY 형식이어야 합니다.")

    url = (settings.ERP_MONTHLY_KPI_URL or "").strip()
    token = (settings.ERP_DASHBOARD_API_KEY or "").strip()
    if not url or not token:
        raise HTTPException(status_code=503, detail="ERP KPI API is not configured.")

    try:
        # timeout 10초: 운영 ?year= 실측 0.19~0.37초(2026-11-13, 164KB) — 여유가 충분해 그대로 둔다
        async with httpx.AsyncClient(timeout=10.0) as client:
            headers = {"Authorization": f"Bearer {token}"}
            # 인자 없는 호출은 params 를 아예 넘기지 않는다(기존 호출 모양 그대로)
            params = {"month": month} if month else ({"year": year} if year else None)
            response = (
                await client.get(url, headers=headers, params=params)
                if params
                else await client.get(url, headers=headers)
            )
        # ERP 의 400 은 '요청한 쪽(범위 밖 달·해)' 잘못이다 — 503 으로 바꾸면 브라우저가 ERP 장애와 구분하지 못한다
        if (month or year) and response.status_code == 400:
            raise HTTPException(status_code=400, detail=_erp_error_text(response))
        response.raise_for_status()
        body = response.json()
        if not isinstance(body, dict):
            raise ValueError("ERP KPI API returned a non-object response.")
        if year:
            return _normalize_year_kpi(body, year)
        return _normalize_month_kpi(body, month) if month else _normalize_monthly_kpi(body)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("ERP monthly KPI lookup failed (month=%s, year=%s): %s", month or "-", year or "-", exc)
        raise HTTPException(status_code=503, detail="ERP KPI data is unavailable.")


def _normalize_materials(payload: Dict[str, Any]) -> Dict[str, Any]:
    # 방어적 재포장: 알려진 키만 뽑아 타입 강제 + 배열 보장 → home.js는 모양 방어 불필요.
    # 깨진/부분 응답이 와도 렌더 계약(stats·cable.groups·etc.groups)은 항상 성립한다.
    cable = payload.get("cable") if isinstance(payload.get("cable"), dict) else {}
    stats = cable.get("stats") if isinstance(cable.get("stats"), dict) else {}
    etc = payload.get("etc") if isinstance(payload.get("etc"), dict) else {}

    def norm_chip(chip: Dict[str, Any]) -> Dict[str, Any]:
        maker = chip.get("maker")  # null은 의미 있음(제조표기 없음) — 보존
        return {
            "remaining": _as_int(chip.get("remaining")),
            "count": _as_int(chip.get("count")),
            "maker": str(maker) if maker is not None else None,
            "remnant": bool(chip.get("remnant")),
            "shipping": bool(chip.get("shipping")),
        }

    def norm_line(line: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "code": _as_str(line.get("code")),
            "totalRemaining": _as_int(line.get("totalRemaining")),
            "drumCount": _as_int(line.get("drumCount")),
            "chips": [norm_chip(c) for c in _as_list(line.get("chips")) if isinstance(c, dict)],
        }

    def norm_cable_group(group: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "voltage": _as_str(group.get("voltage")),
            "lines": [norm_line(l) for l in _as_list(group.get("lines")) if isinstance(l, dict)],
        }

    def norm_etc_item(item: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "name": _as_str(item.get("name")),
            "count": _as_int(item.get("count")),
            "unit": _as_str(item.get("unit")),
        }

    def norm_etc_group(group: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "category": _as_str(group.get("category")),
            "items": [norm_etc_item(i) for i in _as_list(group.get("items")) if isinstance(i, dict)],
        }

    return {
        "status": "success",
        "cable": {
            # 재고 타일은 stats 직접 사용 — 출고중 제외한 창고 실재고(lines에서 재계산 금지)
            "stats": {
                "highVoltageStock": _as_int(stats.get("highVoltageStock")),
                "lowVoltageStock": _as_int(stats.get("lowVoltageStock")),
                "remnantDrums": _as_int(stats.get("remnantDrums")),
            },
            "groups": [norm_cable_group(g) for g in _as_list(cable.get("groups")) if isinstance(g, dict)],
        },
        "etc": {
            "groups": [norm_etc_group(g) for g in _as_list(etc.get("groups")) if isinstance(g, dict)],
        },
        "updatedAt": _as_str(payload.get("updatedAt")),
    }


@router.get("/materials")
async def get_materials(_session=Depends(require_session)):
    url = (settings.ERP_MATERIALS_URL or "").strip()
    token = (settings.ERP_DASHBOARD_API_KEY or "").strip()
    if not url or not token:
        raise HTTPException(status_code=503, detail="ERP materials API is not configured.")

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(
                url,
                headers={"Authorization": f"Bearer {token}"},
            )
        response.raise_for_status()
        body = response.json()
        if not isinstance(body, dict):
            raise ValueError("ERP materials API returned a non-object response.")
        return _normalize_materials(body)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("ERP materials lookup failed: %s", exc)
        raise HTTPException(status_code=503, detail="ERP materials data is unavailable.")


def _normalize_input_days(payload: Dict[str, Any], date_from: str, date_to: str) -> Dict[str, Any]:
    """
    투입일 목록(2026-12-11 기획 §4-1). 원소마다 지중no·공사명·날짜만 통과시킨다(허용목록).
    모양이 틀린 원소는 버리지 않고 ValueError → 응답 전체 503: 일부만 버리면 그 공사의 그날 칸이
    '안 나감'으로 그려지고, 화면상 진짜 '안 나감'과 구분할 방법이 없다(조용한 절단).
    전체가 실패하면 달력은 판정을 아예 빼고 '불러오지 못함' 한 줄을 띄운다.
    """
    raw_items = payload.get("items")
    if not isinstance(raw_items, list):
        raise ValueError("ERP input-days: items 가 배열이 아님")
    items = []
    for i, item in enumerate(raw_items):
        if not isinstance(item, dict):
            raise ValueError(f"ERP input-days: items[{i}] 가 객체가 아님")
        jijung_no = item.get("지중no")
        name = item.get("공사명")
        day = item.get("날짜")
        # 지중no 는 대시보드 일정(work_code)과 맞추는 열쇠라 비면 쓸 수 없다
        if not isinstance(jijung_no, str) or not jijung_no.strip():
            raise ValueError(f"ERP input-days: items[{i}].지중no 가 비었거나 문자열이 아님")
        if not isinstance(name, str):
            raise ValueError(f"ERP input-days: items[{i}].공사명 이 문자열이 아님")
        # 요청 기간 밖 날짜도 모양이 틀린 것으로 본다 — 받은 기간이 요청과 다르면 다른 달의 칸이 칠해진다
        if not isinstance(day, str) or not _DATE_RE.fullmatch(day) or not (date_from <= day <= date_to):
            raise ValueError(f"ERP input-days: items[{i}].날짜 가 형식·기간 밖 ({day!r})")
        items.append({"지중no": jijung_no.strip(), "공사명": name.strip(), "날짜": day})
    return {"status": "success", "from": date_from, "to": date_to, "items": items}


def _is_real_date(value: str) -> bool:
    if not _DATE_RE.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


@router.get("/input-days")
async def get_input_days(date_from: str = Query("", alias="from"), date_to: str = Query("", alias="to"), _session=Depends(require_session)):
    # 월간 계획표의 '나간 일정' 판정 재료. 기간 상한(62일)은 ERP 가 정하고 400 으로 돌려준다 — 규칙을 두 곳에 두지 않는다
    date_from = (date_from or "").strip()
    date_to = (date_to or "").strip()
    if not _is_real_date(date_from) or not _is_real_date(date_to):
        raise HTTPException(status_code=400, detail="from, to 는 YYYY-MM-DD 형식의 실제 날짜여야 합니다.")
    if date_from > date_to:
        raise HTTPException(status_code=400, detail="from 이 to 보다 늦습니다.")

    url = (settings.ERP_INPUT_DAYS_URL or "").strip()
    token = (settings.ERP_DASHBOARD_API_KEY or "").strip()
    if not url or not token:
        raise HTTPException(status_code=503, detail="ERP input-days API is not configured.")

    try:
        # timeout 5초: 달력이 이 응답을 일정과 함께 기다린다(저장·삭제 때마다 다시 부름) — ERP 가 멈춰도 달력은 5초 안에
        # '불러오지 못함' 한 줄과 함께 그려진다. 다른 ERP 중계(10초)보다 짧게 둔 이유
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(
                url,
                headers={"Authorization": f"Bearer {token}"},
                params={"from": date_from, "to": date_to},
            )
        # ERP 400 = 요청한 기간이 잘못(62일 초과 등) — 요청한 쪽 잘못이라 그대로 400
        if response.status_code == 400:
            raise HTTPException(status_code=400, detail=_erp_error_text(response))
        response.raise_for_status()
        body = response.json()
        if not isinstance(body, dict):
            raise ValueError("ERP input-days API returned a non-object response.")
        return _normalize_input_days(body, date_from, date_to)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("ERP input-days lookup failed (%s~%s): %s", date_from, date_to, exc)
        raise HTTPException(status_code=503, detail="ERP input-days data is unavailable.")


@router.get("/monthly-progress-config")
def get_monthly_progress_config(
    month: str = "",
    year: str = "",
    _session=Depends(require_session),
    repo: MonthlyProgressRepository = Depends(get_monthly_progress_repo),
):
    # year 는 연간 표 전용(1~12월 목표 한 번에). month 와 같이 오면 어느 쪽을 원하는지 모르니 거절한다
    year = (year or "").strip()
    if year:
        if month:
            raise HTTPException(status_code=400, detail="month 와 year 는 함께 쓸 수 없습니다.")
        if not _YEAR_RE.fullmatch(year):
            raise HTTPException(status_code=400, detail="year 는 YYYY 형식이어야 합니다.")
        return {"status": "success", "data": repo.get_year_config(year)}
    return {"status": "success", "data": repo.get_config(month or None)}
