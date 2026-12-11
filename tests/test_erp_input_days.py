"""
중계 /api/erp/input-days (2026-12-11 기획 §4-1). ERP 계약은 yjs_erp PR-1:
  GET /api/kpi/input-days?from&to → 200 { from, to, items: [{ 지중no, 공사명, 날짜 }] } / 400 { error } / 401 / 500
모양이 틀린 원소는 버리지 않고 응답 전체를 503 으로 — 일부만 버리면 그 칸이 '안 나감'으로 조용히 그려진다.
"""
import httpx

from app.core.config import settings
from tests.test_smoke_basic_flow import login_as_admin

URL = "https://erp.example.test/input-days"
Q = "/api/erp/input-days?from=2026-11-01&to=2026-11-30"


def _item(지중no="SG26-018", 공사명="안양 지중화", 날짜="2026-11-12", **extra):
    return {"지중no": 지중no, "공사명": 공사명, "날짜": 날짜, **extra}


def _install_fake_erp(monkeypatch, status=200, body=None, calls=None, raise_exc=None, token="test-token"):
    import app.api.erp as erp_api

    monkeypatch.setattr(settings, "ERP_INPUT_DAYS_URL", URL)
    monkeypatch.setattr(settings, "ERP_DASHBOARD_API_KEY", token)

    class _FakeAsyncClient:
        def __init__(self, timeout):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def get(self, url, headers, params=None):
            if calls is not None:
                calls.append({"url": url, "auth": headers.get("Authorization"), "params": params})
            if raise_exc is not None:
                raise raise_exc
            return httpx.Response(status, json=body, request=httpx.Request("GET", url))

    monkeypatch.setattr(erp_api.httpx, "AsyncClient", _FakeAsyncClient)


def test_미로그인은_401(client, monkeypatch):
    calls = []
    _install_fake_erp(monkeypatch, body={"items": []}, calls=calls)
    assert client.get(Q).status_code == 401
    assert calls == []


def test_정상_응답을_그대로_통과(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    calls = []
    body = {"from": "2026-11-01", "to": "2026-11-30", "items": [_item(), _item("JG26-041", "군포", "2026-11-30")]}
    _install_fake_erp(monkeypatch, body=body, calls=calls)

    res = client.get(Q)

    assert res.status_code == 200
    assert calls == [{"url": URL, "auth": "Bearer test-token", "params": {"from": "2026-11-01", "to": "2026-11-30"}}]
    assert res.json() == {
        "status": "success",
        "from": "2026-11-01",
        "to": "2026-11-30",
        "items": [
            {"지중no": "SG26-018", "공사명": "안양 지중화", "날짜": "2026-11-12"},
            {"지중no": "JG26-041", "공사명": "군포", "날짜": "2026-11-30"},
        ],
    }


def test_허용목록_밖_칸은_지운다(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    _install_fake_erp(monkeypatch, body={"items": [_item(금액=1000, 생성자="x")], "debug": "secret"})

    body = client.get(Q).json()

    assert set(body.keys()) == {"status", "from", "to", "items"}
    assert body["items"] == [{"지중no": "SG26-018", "공사명": "안양 지중화", "날짜": "2026-11-12"}]


def test_빈_목록은_200(client, monkeypatch, tmp_path):
    # 정말로 아무도 안 나간 기간 — 실패가 아니다
    login_as_admin(client, monkeypatch, tmp_path)
    _install_fake_erp(monkeypatch, body={"items": []})
    res = client.get(Q)
    assert res.status_code == 200
    assert res.json()["items"] == []


def test_모양이_틀린_원소가_하나라도_있으면_전체_503(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    bad_items = [
        _item(날짜="2026-1112"),          # 날짜 형식 깨짐
        _item(날짜="2026-11-12T00:00"),   # fullmatch — 뒤에 붙은 것도 거절
        _item(날짜="2026-12-01"),         # 요청 기간 밖
        _item(지중no=""),                 # 열쇠 없음
        _item(지중no=None),
        _item(공사명=None),
        "SG26-018",                        # 객체가 아님
    ]
    for bad in bad_items:
        _install_fake_erp(monkeypatch, body={"items": [_item("JG26-041"), bad]})
        res = client.get(Q)
        assert res.status_code == 503, bad
        assert "items" not in res.json()


def test_items가_배열이_아니면_503(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    for body in [{}, {"items": None}, {"items": {"a": 1}}, ["x"]]:
        _install_fake_erp(monkeypatch, body=body)
        assert client.get(Q).status_code == 503, body


def test_형식이_틀린_기간은_ERP를_부르지_않고_400(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    calls = []
    _install_fake_erp(monkeypatch, body={"items": []}, calls=calls)

    for qs in [
        "from=2026-11-01",                       # to 없음
        "from=2026-11-1&to=2026-11-30",
        "from=2026-02-30&to=2026-03-01",          # 달력에 없는 날짜
        "from=2026-11-30&to=2026-11-01",          # from > to
    ]:
        assert client.get(f"/api/erp/input-days?{qs}").status_code == 400, qs
    assert calls == []


def test_ERP_400은_400으로_전달(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    _install_fake_erp(monkeypatch, status=400, body={"error": "기간은 최대 62일입니다"})

    res = client.get(Q)

    assert res.status_code == 400
    assert res.json()["detail"] == "기간은 최대 62일입니다"


def test_ERP_401_500_연결실패는_503(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    for status in (401, 500):
        _install_fake_erp(monkeypatch, status=status, body={"error": "x"})
        assert client.get(Q).status_code == 503, status
    _install_fake_erp(monkeypatch, raise_exc=httpx.ConnectError("down"))
    assert client.get(Q).status_code == 503


def test_토큰_미설정은_ERP를_부르지_않고_503(client, monkeypatch, tmp_path):
    login_as_admin(client, monkeypatch, tmp_path)
    calls = []
    _install_fake_erp(monkeypatch, body={"items": []}, calls=calls, token="")

    assert client.get(Q).status_code == 503
    assert calls == []
