# 홈 도넛·담당자별 진척 ‹ › 지난달 보기 (2026-12-03 기획)

> 요청(조성현): 도넛·담당자별 진척이 이번 달(12월) 고정이라, 가끔 전달을 그래프로 보고 싶다.
> 연간 표에 달별 숫자는 있지만 도넛·담당자 막대·상세 팝업 모양으로는 못 본다.
>
> 세션 규칙: 기획 세션 산출물(미커밋). 구현 세션에서 커밋 → 푸시 → PR → 머지, 세션 보고서. 커밋 메시지는 조성현. 배포는 조성현 수동.
> **선행:** main에 미커밋으로 남은 '담당 미지정 한 줄'(2026-11-27 기획, `home.js?v=20261127a`)을 먼저 PR로 끝낸다 — 같은 `renderManagerProgressHome`을 고친다.

---

## 0. 폐기 이력과 이번 요청의 차이

- 2026-11-10 `817a0c7`: 한 달짜리 계획/실적 **표** + ‹ ›로 도넛까지 같은 달로 이동(`?month=` 재요청, `monthNavState`, 순번, `VIEW_RETURN_MS` 자동 복귀).
- 2026-11-13 `d564af8`(PR #52): 삭제. 이유 = 표가 도넛과 같은 숫자를 반복 + 달 이동이 불편 → 1~12월 연간 표로 교체, "도넛은 항상 이번 달".
- 이번 요청: 표가 아니라 **도넛·담당자 막대·팝업만** 지난달로. 연간 표는 그대로 1~12월 한 화면. → 같은 안의 재제안 아님. 단 사장님은 11-12에 "달 이동 불편"이라 했으므로 기본 화면은 계속 이번 달이고 ‹ ›는 가끔 쓰는 보조 수단.

## 1. 게이트 1 결정 (2026-12-03)

**A안 + 5분 자동 복귀.** 근거(조성현, 2026-12-03 구현 세션): 새 요청 없이 표와 같은 숫자를 보여주려고.

- **A(채택):** ‹ ›는 이미 받아 둔 **연간 응답**에서 그 달을 꺼내 그린다. 새 요청 0. 지난달 도넛·담당자·팝업과 연간 표의 그 달 칸이 같은 응답에서 나와 어긋날 자리가 없다.
  - 대가: 올해 안에서만 이동(1월엔 작년 12월 못 봄 — 1년에 한 달). 지난달은 5분 갱신(연간 표 주기).
- B 기각: `?month=` 재요청(817a0c7 부활) — 해 넘김은 되지만 도넛과 표 칸이 다른 응답 → 잠깐 어긋남 + 순번 코드 재도입.
- C 기각(보류): 연간 표 달 머리글 클릭 — 버튼은 안 늘지만 사장님이 '누를 수 있다'를 알아야 함. A 위에 나중에 얹을 수 있음.
- **자동 복귀 5분:** 전자칠판 상시 표시 → 지난달에 둔 채 자리를 뜨면 틀린 달이 경고 없이 떠 있다. 5분 뒤 이번 달로.

## 2. 지금 코드 (예측 대조 — 2026-12-03)

- 이번 달 고정: `web/home.js` `loadTotalProgressHome` — `ERP_MONTHLY_KPI_API`를 `month` 없이 부름(주석 "도넛은 항상 이번 달이다 … ‹ › 삭제").
- 연간 데이터: `loadYearTableHome` → `buildYearGridFromResponses(kpi.data, cfg.data, year)`가 **담당×월 합계(grid)만 남기고 원본(공사별 행·목표 행·계획외 지정)은 버린다.** 브라우저에 오긴 왔지만 지금은 보관하지 않음 → 보관이 필요.
- 연간 응답에 있는 것: `kpi.months[i] = {month, 상태, split{month, from, to, construction, settlement}}`(미래 달 split=null), `cfg.months[i] = {month, targets, unplannedAssignments}`, `cfg.managers`.
- 연간 응답에 **없는 것:** 관리자 `label`·`total_progress`(도넛 전용 칸, `get_year_config` 주석), `updatedAt`. → 라벨은 `N월`로 만들고, 최신화 줄은 "연간 데이터 HH:MM 기준"(브라우저가 연간 응답을 받은 시각) 또는 숨김 — 구현 때 결정.
- `totalProgressState`를 직접 읽는 곳(지난달 보기에선 전부 '보이는 달 상태'를 읽어야 함): `renderTotalProgressChartHome`, `renderManagerProgressHome`(+ 미지정 줄), `buildTargetFractionHtml`, `formatPeriodDay`, `periodSubText`, `scopedDetailRows`(→`getManagerProgress`), 팝업 3개 `renderProgress*Modal`, `getConstructionTargetThousand`, `getSettlementPercent`, `getTotalProgressPercent`, `getManagerProgress`.

## 3. 구현 (구현 세션)

1. **연간 원본 보관:** `loadYearTableHome`에서 grid를 만든 응답의 `kpiMonths`·`cfgMonths`·`managers`를 `yearTableState.raw`에 같이 저장(grid와 같은 조건 — 성공한 응답만, 갱신 실패 시 직전 raw 유지).
2. **보이는 달 상태 분리:** `monthViewState = { month: '', since: 0 }` (`''` = 이번 달).
   - `shownState()` = 지난달 보는 중이면 `buildPastMonthState(month)`(raw에서 `totalProgressState`와 **같은 모양** 객체: label, erpMonth, periodFrom/To, actualAmountThousand, actualFromErp=true, breakdown=`normalizeBreakdown`, settlement=`normalizeSettlement`, settlementEnabled=true, targets=`normalizeTargets`, managers, unplannedOwner=`toUnplannedOwner`), 아니면 `totalProgressState`.
   - 2번의 읽는 곳 전부 `totalProgressState.` → `shownState().`(쓰는 곳 = `apply*`·`reset*`·`loadTotalProgressHome`은 그대로 live 상태에만 씀).
   - 규칙을 다시 쓰지 않는다: 같은 `normalize*`·`buildManagerProgress` 한 벌(10/14 2안·연간 표와 같은 원칙).
3. **60초 갱신:** live 상태는 계속 갱신, 그리기는 `shownState()`라 지난달 화면이 이번 달로 튀지 않음. 같은 60초 tick에서 `Date.now() - since >= 5분`이면 `month=''`로 돌리고 다시 그림.
4. **범위:** ‹ 왼쪽 끝 = 연간 raw의 1월, › 오른쪽 끝 = 이번 달(`totalProgressState.erpMonth`). raw의 해 ≠ 이번 달의 해(새해 첫 날 연간 표 갱신 전)거나 raw 없음 → ‹ 막음. 미래 달·split 없는 달로는 못 감. 이번 달로 오면 `month=''`(raw가 아니라 60초 live 데이터).
5. **UI:** `home.html` 도넛 제목(`#totalProgressTitle`) 양옆 ‹ ›. 지난달 보는 중에는 제목 옆에 "지난달 보는 중 · 이번 달로"(누르면 복귀) — 표시 없이 다른 달 숫자가 뜨지 않게. 1600×900에서 제목 줄이 안 꺾이는지.
6. **팝업:** 지난달 보는 중에 연 팝업은 그 달 행(부제 기간도 그 달). 팝업이 열린 채 5분 복귀가 일어나면? → 열린 팝업은 그대로 두고 다음 열 때부터 이번 달(또는 팝업 열림 중엔 복귀 미룸) — 구현 때 결정.
7. `home.js` 수정 → `home.html`의 `home.js?v=` 올림.

## 4. 확인

- 11월로 넘겼을 때: 도넛 시공·정산 실적 = 연간 표 11월 합계 칸(천원), 담당자 칸 합(+미지정+계획외) = 도넛. 팝업 합계 = 도넛.
- 60초 갱신이 지나도 11월 유지, 5분 뒤 12월 복귀(시험 땐 상수를 짧게).
- 1월로 끝까지 ‹, 12월에서 › 막힘. 연간 표 실패(raw 없음) 시 ‹ 막힘.
- 콘솔 `[yearTable] 담당 합 ≠ 합계` 경고 없음.
- 390px 폰 폭 제목 줄.

## 5. 구현 결정·확인 (2026-12-03 구현 세션)

- **읽는 곳 한 군데로:** 도넛·담당자·팝업이 읽는 `totalProgressState.` 37곳 + `getManagerProgress`를 `shownState()`로 바꿈(112~660줄 범위에 쓰는 곳 0개 확인). 지난달이면 `buildPastMonthState(month)`가 연간 원본에서 같은 모양 객체를 만들고(raw·달 같으면 캐시), 아니면 live 상태.
- **최신화 줄:** 지난달은 `최신화 (ERP·연간 표) <연간 응답을 받은 시각>` — 숨기지 않고, 이번 달 '(ERP)'와 주기가 다름을 글자로 구분.
- **팝업 열린 채 5분:** 복귀를 미룸(`isProgressModalOpen()`) — 팝업 제목의 달과 뒤 도넛의 달이 갈리지 않게. 닫힌 뒤 다음 60초 갱신에 복귀. 복귀 검사는 60초 tick이라 실제 복귀는 5~6분.
- **강제 복귀:** 보던 달이 `monthNavList()`에 없으면(연간 원본 해 ≠ 이번 달 해, 연간 표 실패, 이번 달이 대체값) 그리기 전에 이번 달로.
- **확인(로컬 + 실제 ERP, 11·12월 테스트 목표 행은 확인 후 삭제):**
  - 11월: 도넛 시공 607,297 / 정산 128,485 = 연간 표 11월 칸 title(천원). 담당자 511,014 + 14,300 + 42,300 + 미지정 39,683 = 607,297. '담당 미지정' 줄이 실데이터로 '목표 없는 공사'와 함께 나옴(#58 미확인 항목 해소).
  - 11월 미지정 숫자 클릭 → "11월 담당 미지정 시공 상세 · 기간 11/1~11/30 · 3건 39,683".
  - 1월까지 ‹ → ‹ 막힘, 1월 334,932 = 표 1월. 12월에서 › 막힘, '이번 달로' 숨김.
  - 시계를 6분 앞으로: 팝업 열림 중 60초 갱신을 지나도 11월 유지 → 닫은 뒤 다음 갱신에 12월 복귀.
  - 1600×900 제목 줄 높이 24px(안 꺾임). 390px: '이번 달로' 단추만 둘째 줄, 가로 넘침 없음.
  - `home.js?v=20261203a` 로드 확인.
- 미확인: 새해 첫날(연간 원본 해 ≠ 이번 달 해) 강제 복귀는 화면으로 재현 못 함(코드상 `monthNavList()`가 `['']`).
- **게이트 3 리뷰(조성현 전부 수용):** ①복귀는 5~6분(60초 tick) — 그대로 ②지난달 '최신화' 시각 = ERP 갱신 시각이 아니라 이 브라우저가 연간 응답을 받은 시각(팝업 부제도 같음) — 그대로, 위 '(ERP·연간 표)' 표기로 구분 ③ERP 일시 이상(연간 표 실패·이번 달 대체값)이면 지난달 → 이번 달로 강제 복귀 — 틀린 달을 남기는 것보다 낫다고 보고 그대로 ④단추 문구 '지난달 보는 중' → **'N월 보는 중 · 이번 달로'**로 수정(몇 달 전이든 보는 달을 그대로).
