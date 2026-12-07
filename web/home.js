(function () {
    // ═══════════════════════════════════════════════════════════════════════
    //  연동 주소
    // ───────────────────────────────────────────────────────────────────────
    //  WEATHER_API_BASE: 날씨는 CORS/키 보호를 위해 백엔드 프록시(`/api/weather/current`) 경유.
    //  자재 현황·진행중 공사 지도는 2026-11-12 홈에서 제거(연간 PR-3) — 연간 표 자리를 만들고,
    //  안 보이는 카드가 ERP 자재 API·카카오 지오코딩을 60초마다 계속 부르지 않게 로더째 뺐다.
    const WEATHER_API_BASE = '/api/weather/current';
    const ERP_MONTHLY_KPI_API = '/api/erp/monthly-kpi';
    const MONTHLY_PROGRESS_CONFIG_API = '/api/erp/monthly-progress-config';
    // 연간 표 갱신 간격(2026-11-13 연간 PR-4 Q5). 연간 응답 1번 = ERP 가 12달을 새로 계산(표 4개 + 1년치 투입실적).
    // 도넛(60초)과 같이 돌리면 화면 하나당 ERP 부하가 5배 — 대가: 지난 달 담당 수정은 최대 5분 뒤 표에 반영된다.
    const YEAR_TABLE_REFRESH_MS = 5 * 60 * 1000;
    // 펼침 기억 키(기기·브라우저마다). 값 '1' = 펼침, 없거나 못 읽으면 접힘
    const YEAR_TABLE_OPEN_KEY = { construction: 'home.yearTable.open.construction', settlement: 'home.yearTable.open.settlement' };
    // ═══════════════════════════════════════════════════════════════════════

    // 6월 총 공정현황 (2026-06-18 기준)
    const JUN_DATA_UPDATED      = '2026-06-18';
    const JUN_TOTAL_PROGRESS    = 34.8;
    const JUN_PLAN_ACTUAL_AMT   = 134362; // 천원 — 계획 공사 실적
    const JUN_EXTRA_ACTUAL_AMT  = 14958;  // 천원 — 계획 외 공사 실적
    const JUN_TOTAL_ACTUAL_AMT  = 149320; // 천원 — 합계
    const totalProgressState = {
        label: '6월',
        totalProgress: JUN_TOTAL_PROGRESS,
        actualAmountThousand: JUN_TOTAL_ACTUAL_AMT,
        actualFromErp: false,
        actualDetailText: `(계획 ${JUN_PLAN_ACTUAL_AMT.toLocaleString('ko-KR')} + 계획외 ${JUN_EXTRA_ACTUAL_AMT.toLocaleString('ko-KR')}천원)`,
        updatedAt: JUN_DATA_UPDATED,
        sourceLabel: '',
        // ERP가 내려준 공사별 실적 내역. null이면 상세를 보여줄 수 없다(구버전 ERP 또는 조회 실패).
        breakdown: null,
        // ERP split.settlement(그 달 끊은 계산서). null + settlementEnabled=true 면 "정산 불러오지 못함".
        settlement: null,
        // split.construction 을 받았을 때만 true — 대체값으로 그리는 중에는 정산 줄 자체를 안 그린다
        settlementEnabled: false,
        // ERP split 의 달('YYYY-MM')과 집계 기간 [from, to) — 달력 월(ERP 공무 화면과 같은 규칙, 2026-11-17부터).
        // 목표도 이 달로 불러온다.
        // '' 이면 옛 ERP·대체값 — 목표는 서버의 달력 월로 불러온다.
        erpMonth: '',
        periodFrom: '',
        periodTo: '',
        // 관리자 페이지에서 넣은 그 달 목표 행. { construction:{rows,totalThousand}, settlement:{...} }
        // null 은 '아직 못 받음'이고, 행이 0개인 것('목표 미등록')과는 다른 상황이다.
        // 목표 총액은 따로 저장하지 않는다 — 도넛 분모도 팝업 합계도 이 rows 의 합에서만 나온다.
        targets: null,
        // 담당자 선택지(서버 target_managers 표). 그래프는 이 순서로 그리고 '미지정'을 맨 끝에 붙인다.
        managers: [],
        // 계획외 공사의 담당 지정 { 지중No → 담당 }. 시공·정산 둘 다 이 담당의 실적에 합쳐진다(목표에는 안 들어감)
        unplannedOwner: new Map(),
    };
    // 연간 표(1~12월). 도넛과 따로 5분마다 받는다 — 도넛 60초 갱신은 이 상태를 건드리지 않는다.
    //   year       : 지금 그린 표의 해(ERP 가 정한 split.month 앞 4자리 — 브라우저 시계를 쓰지 않는다)
    //   requested  : 마지막으로 부른 해. 도넛이 새 해를 알려줬을 때 한 번만 즉시 부르려고 기억한다
    //   grid       : buildYearGrid 결과. null = 아직 한 번도 못 받음
    //   error      : 첫 로드 실패 문구(표 대신 보임) / staleSince : 갱신 실패 시각(직전 표 유지 + 한 줄)
    //   seq        : 늦게 온 응답이 새 응답을 덮지 않게
    //   raw        : grid 를 만든 응답 원본 { year, kpiMonths, cfgMonths, managers, receivedAt } — 도넛 ‹ › 지난달 보기가 여기서 그 달을 꺼낸다.
    //                grid 와 같은 조건(성공한 응답)에서만 바뀐다 — 지난달 도넛과 표의 그 달 칸이 같은 응답에서 나오게
    const yearTableState = { year: '', requested: '', grid: null, raw: null, error: '', staleSince: '', seq: 0 };
    // 도넛·담당자·상세 팝업이 지금 보는 달(2026-12-03 ‹ ›). '' = 이번 달(60초 갱신 상태 totalProgressState),
    // 'YYYY-MM' = 연간 응답(yearTableState.raw)에서 꺼낸 지난달. since = 마지막으로 ‹ › 를 누른 시각(자동 복귀 기준)
    const monthViewState = { month: '', since: 0 };
    // 지난달에 둔 채 자리를 뜨면 전자칠판에 틀린 달이 경고 없이 떠 있다 — 마지막 조작 5분 뒤 이번 달로 돌아간다(60초 갱신 때 검사)
    const MONTH_VIEW_RETURN_MS = 5 * 60 * 1000;
    // 지난달 상태 한 벌 캐시 — 그리기 한 번에 shownState() 를 수십 번 부르므로 raw·달이 같으면 다시 만들지 않는다
    let pastStateCache = { raw: null, month: '', state: null };
    // 목표 상세 팝업이 지금 보여주는 종류(시공/정산). 정렬 상태는 tableSortState 에 따로 둔다.
    // 지금 targets 가 어느 달의 목표인지. 목표 조회가 실패했을 때 다른 달 목표를 남겨 두지 않으려고 기억한다
    let targetsMonth = '';
    const targetModalState = { kind: 'construction' };
    // 상세 팝업 셋이 지금 누구 몫을 보여주는지. type: 'all'(도넛 캡션) | 'manager'(담당자 줄, name) | 'unplanned'(계획외 실적 줄)
    const detailScopeState = { type: 'all', name: '' };
    // ─────────────────────────────────────────────────────────────────────────

    // 담당자별 색상/약칭 (담당자별 진척 그래프)
    const MANAGER_STYLE = {
        '김무선': { color: '#2f6fed', short: '무선' },
        '김상훈': { color: '#e8590c', short: '상훈' },
        '이재규': { color: '#2f9e44', short: '이재' },
        '김단후': { color: '#ae3ec9', short: '단후' },
    };
    const DEFAULT_MANAGER_STYLE = { color: '#64748b', short: '담당' };
    // 담당자별 진척 그래프에서 MANAGER_STYLE 에 없는 담당자에게 주는 예비 색
    const EXTRA_MANAGER_COLORS = ['#0ca678', '#f08c00', '#1098ad', '#d6336c', '#5c7cfa', '#868e96'];

    function managerStyle(name) {
        return MANAGER_STYLE[String(name || '').trim()] || DEFAULT_MANAGER_STYLE;
    }

    function updateNowLabel() {
        const days = ['일', '월', '화', '수', '목', '금', '토'];
        const now = new Date();
        const text = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')} (${days[now.getDay()]})`;
        const el = document.getElementById('homeNowLabel');
        if (el) el.textContent = text;
        const badge = document.getElementById('weatherDateBadge');
        if (badge) badge.textContent = `오늘 ${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
    }

    function toSafeExternalUrl(rawUrl) {
        const raw = String(rawUrl || '').trim();
        if (!raw) return '#';
        if (/^https?:\/\//i.test(raw)) return raw;
        return `https://${raw}`;
    }

    function buildFaviconUrl(rawUrl) {
        try {
            const safeUrl = toSafeExternalUrl(rawUrl || '');
            const parsed = new URL(safeUrl);
            const host = parsed.hostname;
            if (!host) return '';
            return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(host)}`;
        } catch (_e) {
            return '';
        }
    }

    // ══════════ 도넛 ‹ › 지난달 보기 (2026-12-03, A안) ══════════
    // 새 요청 없이 이미 받아 둔 연간 응답에서 그 달을 꺼낸다 — 지난달 도넛·담당자·팝업이 연간 표의 그 달 칸과 같은 응답에서 나온다.
    // 대가: 올해 안에서만 이동(1월엔 작년 12월 못 봄), 지난달 숫자는 5분 주기.

    // 도넛·담당자·팝업이 읽는 상태. 지난달을 보는 중이면 연간 원본으로 만든 같은 모양의 객체, 아니면 60초 live 상태.
    // 읽는 곳만 이걸 거친다 — 쓰는 곳(apply*·reset*·loadTotalProgressHome)은 계속 live 상태에만 쓴다.
    function shownState() {
        if (!monthViewState.month) return totalProgressState;
        return buildPastMonthState(monthViewState.month) || totalProgressState;
    }

    // 연간 원본의 한 달을 totalProgressState 와 같은 모양으로. 규칙은 다시 쓰지 않는다 — 같은 normalize* 를 거친다.
    // 그 달 시공 실적이 없으면(미래·실패) null — 그 달로는 못 간다
    function buildPastMonthState(month) {
        const raw = yearTableState.raw;
        if (!raw) return null;
        if (pastStateCache.raw === raw && pastStateCache.month === month) return pastStateCache.state;
        const i = raw.kpiMonths.findIndex((km) => km && km.month === month);
        const km = i >= 0 ? raw.kpiMonths[i] : null;
        const split = km && km['상태'] !== '미래' && km.split && typeof km.split === 'object' ? km.split : null;
        const breakdown = normalizeBreakdown(split && split.construction);
        const cfgMonth = i >= 0 ? raw.cfgMonths[i] || {} : {};
        const state = !breakdown ? null : {
            label: `${Number(month.slice(5, 7))}월`,
            totalProgress: 0,
            actualAmountThousand: breakdown.totalThousand,
            actualFromErp: true,
            actualDetailText: '',
            updatedAt: raw.receivedAt,
            // 이번 달(60초)과 갱신 주기가 다르다는 걸 최신화 줄에서 말한다
            sourceLabel: '(ERP·연간 표)',
            breakdown,
            settlement: normalizeSettlement(split.settlement),
            settlementEnabled: true,
            erpMonth: month,
            periodFrom: toDateStrings([split.from])[0] || '',
            periodTo: toDateStrings([split.to])[0] || '',
            targets: normalizeTargets(cfgMonth.targets),
            managers: raw.managers,
            unplannedOwner: toUnplannedOwner(cfgMonth.unplannedAssignments),
        };
        pastStateCache = { raw, month, state };
        return state;
    }

    // ‹ › 로 갈 수 있는 달: [올해 지난 달들(시공 실적 있는 달만)..., ''(이번 달)].
    // 연간 원본의 해가 이번 달의 해와 다르면(새해 첫 날 연간 표 갱신 전) 지난달은 없다 — 작년 11월이 '올해 11월'로 보이지 않게
    function monthNavList() {
        const raw = yearTableState.raw;
        const live = totalProgressState.erpMonth;
        if (!raw || !live || raw.year !== live.slice(0, 4)) return [''];
        const past = raw.kpiMonths
            .filter((km) => km && km.month < live && km['상태'] !== '미래' &&
                km.split && km.split.construction && Array.isArray(km.split.construction.rows))
            .map((km) => km.month);
        return [...past, ''];
    }

    function moveMonthView(step) {
        const list = monthNavList();
        const next = list[list.indexOf(monthViewState.month) + step];
        if (next === undefined) return;
        monthViewState.month = next;
        monthViewState.since = Date.now();
        renderTotalProgressChartHome();
    }

    function isProgressModalOpen() {
        return ['progressActualModal', 'progressSettlementModal', 'progressTargetModal']
            .some((id) => { const el = document.getElementById(id); return !!el && el.classList.contains('show'); });
    }

    // 60초 갱신 때 부른다. 상세 팝업이 열려 있으면 복귀를 미룬다 — 팝업은 연 순간의 달로 그려져 있어,
    // 뒤의 도넛만 이번 달로 바뀌면 팝업 제목의 달과 뒤 화면의 달이 갈린다. 닫힌 뒤 다음 갱신(최대 60초)에 돌아간다
    function checkMonthViewReturn() {
        if (!monthViewState.month) return;
        if (Date.now() - monthViewState.since < MONTH_VIEW_RETURN_MS) return;
        if (isProgressModalOpen()) return;
        monthViewState.month = '';
    }

    function renderMonthNav() {
        const list = monthNavList();
        const idx = list.indexOf(monthViewState.month);
        const prev = document.getElementById('tpMonthPrev');
        const next = document.getElementById('tpMonthNext');
        const back = document.getElementById('tpMonthBack');
        if (prev) prev.disabled = idx <= 0;
        if (next) next.disabled = !monthViewState.month;
        // 표시 없이 다른 달 숫자가 뜨지 않게 — 지난달이면 제목 옆에 늘 이 단추가 보인다(누르면 이번 달로)
        if (back) {
            back.style.display = monthViewState.month ? '' : 'none';
            // 몇 달 전이든 '지난달'로 읽히지 않게 보는 달을 그대로 적는다(게이트 3 리뷰 4)
            if (monthViewState.month) back.textContent = `${Number(monthViewState.month.slice(5, 7))}월 보는 중 · 이번 달로`;
        }
    }

    function renderTotalProgressChartHome() {
        // 보던 지난달이 더는 갈 수 없는 달이면(새해·연간 표 실패·이번 달이 대체값) 이번 달로 — 다른 달 숫자를 남기지 않는다
        if (monthViewState.month && !monthNavList().includes(monthViewState.month)) monthViewState.month = '';
        renderMonthNav();
        const percent = getTotalProgressPercent();
        const settle = getSettlementPercent();
        const donutEl = document.getElementById('totalProgressDonut');
        const valueEl = document.getElementById('totalProgressValue');
        const settleEl = document.getElementById('totalProgressSettleValue');
        const settleRowEl = document.getElementById('totalProgressSettleRow');
        const settleLegendEl = document.getElementById('totalProgressLegendSettle');
        const amtEl = document.getElementById('totalProgressAmount');
        const titleEl = document.getElementById('totalProgressTitle');
        if (!donutEl || !valueEl) return;
        const label = shownState().label || '6월';
        if (titleEl) titleEl.textContent = `${label} 총 공정률`;
        // 못 받음(targets=null)과 목표 미등록(행 0개)은 캡션과 같은 말로 구분한다 — 고칠 곳이 다르다.
        // 도넛 가운데는 좁아서 '목표 미등록' 대신 '미등록'으로 줄인다(캡션에 전체 문구가 있다).
        const noTargetText = !shownState().targets ? '-' : '미등록';
        donutEl.style.setProperty('--progress', String(percent === null ? 0 : Math.min(100, percent)));
        valueEl.textContent = percent === null ? noTargetText : `${percent}%`;

        // 안쪽 링(정산). 대체값 화면에선 정산을 아예 안 받았으므로 링·가운데 줄·범례를 모두 감춘다.
        const showSettle = settle.state !== 'hidden';
        donutEl.classList.toggle('no-settle', !showSettle);
        if (settleRowEl) settleRowEl.style.display = showSettle ? '' : 'none';
        if (settleLegendEl) settleLegendEl.style.display = showSettle ? '' : 'none';
        donutEl.style.setProperty('--settle', String(settle.state === 'ok' ? Math.min(100, settle.value) : 0));
        if (settleEl) {
            settleEl.textContent = settle.state === 'ok' ? `${settle.value}%`
                : settle.state === 'notarget' ? '미등록' : '-';
        }
        if (amtEl) {
            const detailHtml = shownState().actualDetailText
                ? `<br><span style="font-size:0.74rem;color:#7a8fa3;font-weight:500;white-space:nowrap;">${escapeHtml(shownState().actualDetailText)}</span>`
                : '';
            const sourceText = shownState().sourceLabel ? ` ${shownState().sourceLabel}` : '';
            // ERP에서 시공 실적을 받았을 때만 '시공 실적'이라 부른다 — 대체값은 무엇의 합인지 보장할 수 없다
            const actualLabel = shownState().actualFromErp ? '시공' : '실적';
            // 정산은 시공과 더하는 숫자가 아니다(대부분 이미 시공으로 잡힌 일의 청구) — 별도 줄로만 보여준다
            let settlementHtml = '';
            if (shownState().settlementEnabled) {
                const s = shownState().settlement;
                settlementHtml = s
                    ? `<br><span class="tp-clickable" role="button" tabindex="0" data-tp-open="settlement">` +
                          `정산 <b>${Number(s.totalThousand).toLocaleString('ko-KR')}</b></span>` +
                      buildTargetFractionHtml('settlement')
                    : `<br><span style="font-size:0.74rem;color:#aab8c6;white-space:nowrap;">정산 불러오지 못함</span>`;
            }
            // 목표는 자기 실적 바로 뒤에 '/ 목표'로 붙인다 — 목표를 별도 줄로 두면 바로 위 줄의 목표처럼 읽힌다
            amtEl.innerHTML =
                `<span class="tp-clickable" role="button" tabindex="0" data-tp-open="actual">` +
                    `${actualLabel} <b>${Number(shownState().actualAmountThousand || 0).toLocaleString('ko-KR')}</b></span>` +
                buildTargetFractionHtml('construction') +
                detailHtml +
                settlementHtml +
                `<br><span style="font-size:0.71rem;color:#aab8c6;white-space:nowrap;">최신화${sourceText} ${escapeHtml(shownState().updatedAt)}</span>`;
        }
        // 담당자 그래프는 도넛과 같은 상태(targets·breakdown·settlement)에서 그린다 — 도넛이 다시 그려질 때 항상 같이.
        // 연간 표는 여기서 그리지 않는다 — 표는 5분 데이터로만 다시 그린다(60초 도넛 갱신이 표를 건드리지 않게)
        renderManagerProgressHome();
    }

    // 담당자 한 줄(시공 또는 정산). 100%에서 자르지 않는다 — 계획보다 얼마나 부족/초과했는지가 다음 달 계획을 고치는 근거다.
    // (부족/초과 금액 글씨는 사장님 요청으로 뺐다 — %와 '실적 / 목표'로 읽는다)
    // 넘치면 막대 전체를 실적 기준으로 줄이고, 목표 지점에 세로 눈금을 세운다(눈금 오른쪽이 초과분).
    // 실적·목표 숫자는 누르면 그 담당자 몫의 상세가 뜬다(도넛 캡션과 같은 자리 규칙). 보여줄 행이 없는 숫자('-'·'목표 없음')는 누르지 않게 둔다.
    function buildManagerLineHtml(kindClass, label, cell, name) {
        const fmt = (n) => Number(n).toLocaleString('ko-KR');
        const hasActual = cell.actualThousand !== null;
        const scopeAttr = `data-tp-scope="manager" data-tp-mgr="${escapeHtml(name)}"`;
        const clickable = (open, text) =>
            `<span class="tp-clickable" role="button" tabindex="0" data-tp-open="${open}" ${scopeAttr}>${text}</span>`;
        const actualText = hasActual
            ? clickable(kindClass === 'construction' ? 'actual' : 'settlement', fmt(cell.actualThousand))
            : '-';
        const targetText = cell.targetThousand ? clickable(`target-${kindClass}`, fmt(cell.targetThousand)) : '목표 없음';
        const pct = hasActual && cell.targetThousand > 0
            ? Math.round((cell.actualThousand / cell.targetThousand) * 1000) / 10
            : null;
        const scale = pct === null ? 100 : Math.max(100, pct);
        const width = pct === null ? 0 : (pct / scale) * 100;
        const marker = pct !== null && pct > 100
            ? `<i class="mgr-goal" style="left:${(100 / scale) * 100}%"></i>` : '';
        return `<div class="mgr-line ${kindClass}"><span>${label}</span>` +
            `<div class="mgr-bar"><span style="width:${width}%"></span>${marker}</div>` +
            `<span class="mgr-val"><b>${pct === null ? '-' : `${pct}%`}</b>${actualText} / ${targetText}</span></div>`;
    }

    function renderManagerProgressHome() {
        const listEl = document.getElementById('managerProgressList');
        if (!listEl) return;
        const t = shownState().targets;
        if (!t) {
            listEl.innerHTML = '<div class="text-muted small">목표를 불러오지 못했습니다.</div>';
            return;
        }
        if (!t.construction.rows.length && !t.settlement.rows.length) {
            listEl.innerHTML = '<div class="text-muted small">이번 달 목표 행이 없습니다(관리자 페이지에서 등록).</div>';
            return;
        }
        // 대체값 화면(ERP 시공 실적 없음)에선 breakdown 이 null — 실적 '-'로 목표만 보여준다
        const construction = getManagerProgress('construction');
        const showSettle = shownState().settlementEnabled;
        const settlement = getManagerProgress('settlement');
        const empty = (actual) => ({ targetThousand: 0, actualThousand: actual ? 0 : null });
        const cell = (map, name, actual) => map.get(name) || empty(actual);
        const fmt = (n) => Number(n).toLocaleString('ko-KR');

        // 목록에 없는 이름(목록에서 빠진 옛 담당자)이 행에 남아 있으면 그 칸도 그린다 — 안 그리면 그 금액이 그래프에서 사라진다
        const names = [...shownState().managers];
        [...construction.buckets.keys(), ...settlement.buckets.keys()].forEach((n) => { if (n && !names.includes(n)) names.push(n); });

        const rowsHtml = names.map((name, idx) => {
            // MANAGER_STYLE 에 없는 새 담당자(관리자 화면에서 추가)는 회색이면 구분이 안 되므로 예비 색을 순서대로 준다
            const color = MANAGER_STYLE[name] ? MANAGER_STYLE[name].color : EXTRA_MANAGER_COLORS[idx % EXTRA_MANAGER_COLORS.length];
            return `<div class="mgr-row">` +
                `<div class="mgr-name"><i style="background:${color}"></i>${escapeHtml(name)}</div>` +
                buildManagerLineHtml('construction', '시공', cell(construction.buckets, name, shownState().breakdown), name) +
                (showSettle ? buildManagerLineHtml('settlement', '정산', cell(settlement.buckets, name, shownState().settlement), name) : '') +
                `</div>`;
        }).join('');

        // '' = 담당 미지정(ERP에서 담당이 안 붙은 실적, 또는 담당 칸이 생기기 전의 옛 목표 행). 미지정 행이 있을 때만 그린다 —
        // 안 그리면 그 금액이 합계에서 빠진다(ERP에서 담당을 지정하면 저절로 사라진다).
        // 칸이 아니라 막대 없는 한 줄인 이유: 담당자 칸과 같은 모양이면 담당자가 한 명 더 있는 것처럼 보이고, 목표가 없어 막대도 늘 비어 있었다(2026-11-27).
        // 숫자는 담당자 칸과 같은 속성(scope=manager, mgr='')으로 누른다 — 상세 팝업 경로를 새로 만들지 않는다.
        const unassignedScope = 'data-tp-scope="manager" data-tp-mgr=""';
        const unassignedPart = (kindClass, label, open, map, actualSrc) => {
            if (!map.has('')) return '';
            const c = cell(map, '', actualSrc);
            const actualText = c.actualThousand === null
                ? '<b>-</b>'
                : `<span class="tp-clickable" role="button" tabindex="0" data-tp-open="${open}" ${unassignedScope}><b>${fmt(c.actualThousand)}</b></span>`;
            // 옛 목표 행(담당 빈칸)이 남아 있으면 그 목표도 보여준다 — 안 보이면 도넛 목표 합과 담당자 목표 합이 어긋난다
            const targetText = c.targetThousand
                ? ` / <span class="tp-clickable" role="button" tabindex="0" data-tp-open="target-${kindClass}" ${unassignedScope}>${fmt(c.targetThousand)}</span>`
                : '';
            return `<span>${label} ${actualText}${targetText}</span>`;
        };
        const unassignedParts = unassignedPart('construction', '시공', 'actual', construction.buckets, shownState().breakdown) +
            (showSettle ? unassignedPart('settlement', '정산', 'settlement', settlement.buckets, shownState().settlement) : '');
        const unassignedHasTarget = cell(construction.buckets, '', null).targetThousand > 0 ||
            (showSettle && cell(settlement.buckets, '', null).targetThousand > 0);
        const unassignedHtml = unassignedParts
            ? `<div class="mgr-unplanned unassigned"><span class="mgr-name-sm"><i class="mgr-dot"></i>담당 미지정</span>` + unassignedParts +
                (unassignedHasTarget ? '' : '<span class="text-muted">목표 없는 공사</span>') + `</div>`
            : '';

        // 계획외: 목표 행이 없는 공사의 실적. %는 없고 금액만 — 이 줄이 있어야 담당자 칸들의 합이 도넛 숫자와 같아진다
        // 누르면 담당도 목표도 없는 공사만 모은 상세가 뜬다 — 관리자 화면에서 누구에게 지정할지 고를 때 보는 목록
        const unplanned = (open, label, v) => (v === null
            ? `<span>${label} <b>-</b></span>`
            : `<span class="tp-clickable" role="button" tabindex="0" data-tp-open="${open}" data-tp-scope="unplanned">${label} <b>${fmt(v)}</b></span>`);
        // 행이 전부 ERP 담당을 달고 오면 그 종류의 계획외는 구조상 늘 0이다 — '0'을 그리면 "목표에 없는 공사가 없다"로 읽히니 칸째 뺀다.
        // (옛 ERP 이거나 담당을 버린 행이 하나라도 있으면 옛 규칙이 살아 있으므로 그린다)
        const breakdownRows = shownState().breakdown ? shownState().breakdown.rows : [];
        const constructionByErp = breakdownRows.length > 0 && breakdownRows.every((r) => Array.isArray(r.managers));
        const settlementRows = shownState().settlement ? shownState().settlement.rows : [];
        const settlementByErp = settlementRows.length > 0 && settlementRows.every((r) => typeof r.manager === 'string');
        const unplannedParts = (constructionByErp ? '' : unplanned('actual', '시공', construction.unplannedThousand)) +
            (showSettle && !settlementByErp ? unplanned('settlement', '정산', settlement.unplannedThousand) : '');
        const unplannedHtml = unplannedParts
            ? `<div class="mgr-unplanned"><span class="mgr-name-sm">계획외 실적</span>` + unplannedParts +
                `<span class="text-muted">목표에 없는 공사</span></div>`
            : '';
        listEl.innerHTML = rowsHtml + unassignedHtml + unplannedHtml;
    }

    // 캡션의 ' / 목표천원' 조각. 누르면 그 종류의 목표 상세가 열린다.
    // 아직 못 받았으면 '-', 받았는데 행이 없으면 '목표 미등록' — 둘은 고칠 곳이 다르다(네트워크 vs 관리자 입력).
    function buildTargetFractionHtml(kind) {
        const t = shownState().targets;
        let text;
        if (!t) text = '-';
        else if (!t[kind].rows.length) text = '목표 미등록';
        else text = `<b>${t[kind].totalThousand.toLocaleString('ko-KR')}</b>천원`;
        return ` / <span class="tp-clickable" role="button" tabindex="0" data-tp-open="target-${kind}">${text}</span>`;
    }

    // ══════════ 총 공정률 실적 상세 팝업 ══════════

    // 날짜 한 칸의 표기. 옛 ERP(금요일 기준, ~2026-11-16)는 기간이 달을 넘나들었다(9월 표에 8/31) —
    // 카드 제목의 달과 같은 날짜는 '일'만, 다른 달 날짜는 '월/일'로 적어 31일이 어느 달인지 헷갈리지 않게 한다.
    function formatPeriodDay(ymd) {
        const m = Number(ymd.slice(5, 7));
        const d = Number(ymd.slice(8, 10));
        const month = shownState().erpMonth;
        return month && ymd.slice(0, 7) !== month ? `${m}/${d}` : String(d);
    }

    // 정산 표의 '일' 칸. 같은 달이면 '23일', 다른 달 계산서(주차 기간이 달을 넘음)면 '8/31'. 옛 ERP 응답이면 day 로.
    function formatSettlementDay(r) {
        if (r.date) {
            const text = formatPeriodDay(r.date);
            return text.includes('/') ? text : `${text}일`;
        }
        return r.day === null ? '' : `${r.day}일`;
    }

    // 공사명 아래 진행 날짜 한 줄.
    // 날짜가 없으면(그 달 작업 없이 준공만 반영된 공사) 줄 자체를 안 그린다 — 빈 줄도 시선을 뺏는다.
    function buildProgressDaysHtml(row) {
        // 전체 날짜(dates)가 있으면 그것으로, 옛 ERP 응답이면 '일'(days)로 그린다
        const items = (row.dates && row.dates.length)
            ? row.dates.map((ymd) => ({ text: formatPeriodDay(ymd), night: row.nightDates.includes(ymd) }))
            : (row.days || []).map((d) => ({ text: String(d), night: (row.nightDays || []).includes(d) }));
        if (!items.length) return '';
        const text = items
            .map((it) => (it.night
                ? `<span class="night">${it.text}(야간)</span>`
                : `<span class="n">${it.text}</span>`))
            .join('<span class="n">, </span>');
        return `<span class="tp-days">${text}</span>`;
    }

    // 팝업 부제에 붙일 집계 기간. 달력 월과 다르다는 걸 그 자리에서 말한다 — 안 그러면 ERP 홈 KPI(달력 월)와 숫자가 달라 보일 때 이유를 알 길이 없다.
    function periodSubText() {
        const { periodFrom: from, periodTo: to } = shownState();
        if (!from || !to) return '';
        // to 는 미포함 — 마지막 날은 그 전날(일요일)이다. 날짜 산술은 UTC 자정에서만 해 기기 시간대에 흔들리지 않게 한다
        const last = new Date(`${to}T00:00:00Z`);
        last.setUTCDate(last.getUTCDate() - 1);
        const md = (ymd) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
        return ` · 기간 ${md(from)}~${md(last.toISOString().slice(0, 10))}`;
    }

    // 팝업 제목에 끼울 '누구 몫' 글자. 전체면 빈 문자열.
    function detailScopeText() {
        if (detailScopeState.type === 'manager') return `${detailScopeState.name || '담당 미지정'} `;
        if (detailScopeState.type === 'unplanned') return '계획외 ';
        return '';
    }

    // 지금 범위에 해당하는 행. 담당자·계획외는 그래프가 쓰는 getManagerProgress 의 목록을 그대로 꺼낸다 — 거르는 규칙을 여기서 다시 쓰지 않는다.
    //   kind:  'construction' | 'settlement'
    //   which: 'actual'(실적 행) | 'target'(목표 행)
    //   allRows: 전체 범위일 때 쓸 원본 행
    function scopedDetailRows(kind, which, allRows) {
        if (detailScopeState.type === 'all') return allRows;
        const progress = getManagerProgress(kind);
        if (!progress) return [];
        if (detailScopeState.type === 'unplanned') return which === 'actual' ? progress.unplannedRows : [];
        const b = progress.buckets.get(detailScopeState.name);
        if (!b) return [];
        return which === 'actual' ? b.actualRows : b.targetRows;
    }

    function renderProgressActualModal() {
        const label = shownState().label || '';
        const titleEl = document.getElementById('progressActualTitle');
        const subEl = document.getElementById('progressActualSub');
        const bodyEl = document.getElementById('progressActualBody');
        if (!bodyEl) return;
        const who = detailScopeText();
        if (titleEl) titleEl.textContent = shownState().actualFromErp ? `${label} ${who}시공 상세` : `${label} ${who}실적 상세`;
        if (subEl) subEl.textContent = `ERP 최신화 ${shownState().updatedAt || '-'}${periodSubText()}`;

        const breakdown = shownState().breakdown;
        // 못 불러온 경우 빈 표를 띄우지 않는다 — 빈 표는 "실적이 0건"과 화면상 구분이 안 된다.
        if (!breakdown) {
            bodyEl.innerHTML = '<div class="tp-error">ERP에서 실적 상세를 불러오지 못했습니다.<br>' +
                '도넛에 보이는 숫자는 <b>최근 저장된 대체값</b>이라 상세와 맞지 않을 수 있습니다.</div>';
            return;
        }
        // 반대로 진짜로 0건인 달은 그렇게 말한다. 위 에러 문구를 재활용하면 없는 고장을 있다고 하는 것.
        // 합계는 보여주는 행의 합으로 다시 만든다 — 전체면 도넛 캡션 숫자, 담당자면 그 막대의 실적 숫자와 같은 배열에서 나온다
        const rows = scopedDetailRows('construction', 'actual', breakdown.rows);
        if (rows.length === 0) {
            bodyEl.innerHTML = `<div class="tp-empty">${escapeHtml(label)} ${escapeHtml(who)}실적이 아직 없습니다.</div>`;
            return;
        }

        const rowsHtml = sortDetailRows(rows, 'actual').map((r) => `<tr>` +
            `<td class="tp-no">${escapeHtml(r.jijungNo)}</td>` +
            `<td class="tp-name">${escapeHtml(r.name)}${buildProgressDaysHtml(r)}</td>` +
            `<td class="tp-amt ${r.amountThousand < 0 ? 'minus' : ''}">` +
                `${r.amountThousand.toLocaleString('ko-KR')}</td>` +
            `</tr>`).join('');

        bodyEl.innerHTML =
            `<div class="tp-table-wrap"><table class="tp-table">` +
                `<thead><tr>` +
                    sortableTh('actual', 'jijungNo', '지중No', 'width:110px;') +
                    `<th>공사명</th>` +
                    sortableTh('actual', 'amount', '실적 (천원)', 'width:130px;text-align:right;') +
                `</tr></thead>` +
                `<tbody>${rowsHtml}</tbody>` +
            `</table></div>` +
            `<div class="tp-foot">` +
                `<span class="lb">합계 <span style="font-weight:500;color:#4a7ab5;">(${rows.length}건)</span>` +
                    `<span class="match">       </span></span>` +
                `<span class="v">${sumThousand(rows).toLocaleString('ko-KR')} 천원</span>` +
            `</div>`;
    }

    function renderProgressSettlementModal() {
        const label = shownState().label || '';
        const titleEl = document.getElementById('progressSettlementTitle');
        const subEl = document.getElementById('progressSettlementSub');
        const bodyEl = document.getElementById('progressSettlementBody');
        if (!bodyEl) return;
        const who = detailScopeText();
        if (titleEl) titleEl.textContent = `${label} ${who}정산 상세`;
        if (subEl) subEl.textContent = `기성·준공 계산서 · ERP 최신화 ${shownState().updatedAt || '-'}${periodSubText()}`;

        const s = shownState().settlement;
        if (!s) {
            bodyEl.innerHTML = '<div class="tp-error">ERP에서 정산 상세를 불러오지 못했습니다.</div>';
            return;
        }
        // 진짜로 0건인 달은 그렇게 말한다 — 위 에러 문구를 재활용하면 없는 고장을 있다고 하는 것
        // 합계는 보여주는 행의 합 — 담당자 범위면 그 담당자 정산 막대의 실적 숫자와 같은 배열이다
        const rows = scopedDetailRows('settlement', 'actual', s.rows);
        if (rows.length === 0) {
            bodyEl.innerHTML = `<div class="tp-empty">${escapeHtml(label)} ${escapeHtml(who)}끊은 계산서가 아직 없습니다.</div>`;
            return;
        }

        const rowsHtml = sortDetailRows(rows, 'settlement').map((r) => `<tr>` +
            `<td class="tp-no">${escapeHtml(r.jijungNo)}</td>` +
            `<td class="tp-name">${escapeHtml(r.name)}</td>` +
            `<td class="tp-kind">${escapeHtml(r.kind)}</td>` +
            `<td class="tp-kind" style="text-align:right;">${formatSettlementDay(r)}</td>` +
            `<td class="tp-amt ${r.amountThousand < 0 ? 'minus' : ''}">` +
                `${r.amountThousand.toLocaleString('ko-KR')}</td>` +
            `</tr>`).join('');

        bodyEl.innerHTML =
            `<div class="tp-table-wrap"><table class="tp-table">` +
                `<thead><tr>` +
                    sortableTh('settlement', 'jijungNo', '지중No', 'width:110px;') +
                    `<th>공사명</th>` +
                    `<th style="width:80px;">구분</th>` +
                    `<th style="width:50px;text-align:right;">일</th>` +
                    sortableTh('settlement', 'amount', '금액 (천원)', 'width:120px;text-align:right;') +
                `</tr></thead>` +
                `<tbody>${rowsHtml}</tbody>` +
            `</table></div>` +
            `<div class="tp-foot">` +
                `<span class="lb">합계 <span style="font-weight:500;color:#4a7ab5;">(${rows.length}건)</span>` +
                    `<span class="match">       </span></span>` +
                `<span class="v">${sumThousand(rows).toLocaleString('ko-KR')} 천원</span>` +
            `</div>`;
    }

    const TARGET_KIND_TEXT = { construction: '시공', settlement: '정산' };

    // 상세 팝업 셋(실적·정산·목표)의 정렬 상태. key 가 null 이면 서버가 보낸 순서 그대로 둔다.
    // 팝업을 닫았다 다시 열어도 유지한다 — 60초마다 ERP 값이 새로 와도 사용자가 고른 순서가 풀리지 않게.
    const tableSortState = {
        actual: { key: null, dir: 'asc' },
        settlement: { key: null, dir: 'asc' },
        target: { key: 'jijungNo', dir: 'asc' },
    };

    // 지중No는 문자열이라 그냥 비교하면 '99'가 '101'보다 뒤로 간다 — numeric 옵션으로 숫자 덩어리는 숫자로 비교한다
    function compareJijungNo(a, b) {
        return a.jijungNo.localeCompare(b.jijungNo, 'ko', { numeric: true });
    }

    // 원본 배열은 건드리지 않는다(slice) — 합계는 여전히 원본 rows 에서 나오고, 정렬은 보여주는 순서만 바꾼다
    function sortDetailRows(rows, table) {
        const { key, dir } = tableSortState[table];
        if (!key) return rows;
        const sign = dir === 'asc' ? 1 : -1;
        return rows.slice().sort((a, b) => {
            const diff = key === 'amount' ? a.amountThousand - b.amountThousand : compareJijungNo(a, b);
            // 금액이 같은 행끼리는 지중No 순으로 — 다시 그릴 때마다 순서가 흔들리지 않게
            return diff !== 0 ? diff * sign : compareJijungNo(a, b);
        });
    }

    function sortableTh(table, key, label, style) {
        const st = tableSortState[table];
        const arrow = st.key !== key ? '' : (st.dir === 'asc' ? ' ▲' : ' ▼');
        return `<th class="tp-sort" style="${style}" role="button" tabindex="0" data-tp-sort="${key}">${label}${arrow}</th>`;
    }

    // 같은 열을 다시 누르면 방향만 뒤집는다. 금액은 처음 누를 때 큰 것부터 — 보통 큰 공사부터 본다.
    function toggleDetailSort(table, key) {
        const st = tableSortState[table];
        if (st.key === key) {
            st.dir = st.dir === 'asc' ? 'desc' : 'asc';
        } else {
            st.key = key;
            st.dir = key === 'amount' ? 'desc' : 'asc';
        }
        if (table === 'actual') renderProgressActualModal();
        else if (table === 'settlement') renderProgressSettlementModal();
        else renderProgressTargetModal();
    }

    function renderProgressTargetModal() {
        const label = shownState().label || '';
        const kind = targetModalState.kind;
        const kindText = TARGET_KIND_TEXT[kind];
        const titleEl = document.getElementById('progressTargetTitle');
        const bodyEl = document.getElementById('progressTargetBody');
        if (!bodyEl) return;
        const who = detailScopeText();
        if (titleEl) titleEl.textContent = `${label} ${who}${kindText} 목표 상세`;

        const t = shownState().targets;
        if (!t) {
            bodyEl.innerHTML = '<div class="tp-error">목표를 불러오지 못했습니다.</div>';
            return;
        }
        const target = t[kind];
        if (!target.rows.length) {
            bodyEl.innerHTML = `<div class="tp-empty">${escapeHtml(label)} ${kindText} 목표가 아직 등록되지 않았습니다.<br>` +
                `<span style="font-size:0.79rem;">관리자 페이지 → 월별 총 공정률 목표 관리에서 추가할 수 있습니다.</span></div>`;
            return;
        }

        // 담당자 범위면 그 담당자 목표 행만 — 합계가 막대의 목표 숫자와 같은 배열에서 나온다
        const rows = scopedDetailRows(kind, 'target', target.rows);
        if (rows.length === 0) {
            bodyEl.innerHTML = `<div class="tp-empty">${escapeHtml(label)} ${escapeHtml(who)}${kindText} 목표 행이 없습니다.</div>`;
            return;
        }

        const rowsHtml = sortDetailRows(rows, 'target').map((r) => `<tr>` +
            `<td class="tp-no">${escapeHtml(r.jijungNo)}</td>` +
            `<td class="tp-name">${escapeHtml(r.name)}</td>` +
            `<td class="tp-amt">${r.amountThousand.toLocaleString('ko-KR')}</td>` +
            `</tr>`).join('');

        bodyEl.innerHTML =
            `<div class="tp-table-wrap"><table class="tp-table">` +
                `<thead><tr>` +
                    sortableTh('target', 'jijungNo', '지중No', 'width:110px;') +
                    `<th>공사명</th>` +
                    sortableTh('target', 'amount', '목표 (천원)', 'width:140px;text-align:right;') +
                `</tr></thead>` +
                `<tbody>${rowsHtml}</tbody>` +
            `</table></div>` +
            `<div class="tp-foot">` +
                `<span class="lb">합계 <span style="font-weight:500;color:#4a7ab5;">(${rows.length}건)</span></span>` +
                `<span class="v">${sumThousand(rows).toLocaleString('ko-KR')} 천원</span>` +
            `</div>`;
    }

    // scopeEl: 누른 글자. data-tp-scope 가 없으면(도넛 캡션) 전체 범위로 연다 — 직전에 담당자 팝업을 열었어도 범위가 남지 않게.
    function openProgressDetail(which, scopeEl) {
        const scope = scopeEl && scopeEl.dataset.tpScope;
        detailScopeState.type = scope === 'manager' || scope === 'unplanned' ? scope : 'all';
        detailScopeState.name = scope === 'manager' ? (scopeEl.dataset.tpMgr || '') : '';
        if (which === 'actual') {
            renderProgressActualModal();
            bootstrap.Modal.getOrCreateInstance(document.getElementById('progressActualModal')).show();
            return;
        }
        if (which === 'settlement') {
            renderProgressSettlementModal();
            bootstrap.Modal.getOrCreateInstance(document.getElementById('progressSettlementModal')).show();
            return;
        }
        if (which === 'target-construction' || which === 'target-settlement') {
            targetModalState.kind = which === 'target-construction' ? 'construction' : 'settlement';
            renderProgressTargetModal();
            bootstrap.Modal.getOrCreateInstance(document.getElementById('progressTargetModal')).show();
        }
    }

    // 캡션은 렌더할 때마다 innerHTML로 새로 그려지므로, 핸들러는 바뀌지 않는 부모에 한 번만 건다
    function bindProgressDetailHandlers() {
        // 상세 표의 정렬 머리글도 innerHTML 로 다시 그려지므로 바뀌지 않는 팝업 본문에 건다
        [['progressActualBody', 'actual'], ['progressSettlementBody', 'settlement'], ['progressTargetBody', 'target']]
            .forEach(([id, table]) => {
                const body = document.getElementById(id);
                if (!body) return;
                body.addEventListener('click', (e) => {
                    const th = e.target.closest('[data-tp-sort]');
                    if (th) toggleDetailSort(table, th.dataset.tpSort);
                });
                body.addEventListener('keydown', (e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    const th = e.target.closest('[data-tp-sort]');
                    if (!th) return;
                    e.preventDefault();
                    toggleDetailSort(table, th.dataset.tpSort);
                });
            });
        // 도넛 캡션과 담당자 그래프(계획외 줄 포함). 둘 다 innerHTML 로 다시 그려지므로 바뀌지 않는 부모에 건다
        ['totalProgressAmount', 'managerProgressList'].forEach((id) => {
            const host = document.getElementById(id);
            if (!host) return;
            host.addEventListener('click', (e) => {
                const el = e.target.closest('[data-tp-open]');
                if (el) openProgressDetail(el.dataset.tpOpen, el);
            });
            host.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                const el = e.target.closest('[data-tp-open]');
                if (!el) return;
                e.preventDefault();
                openProgressDetail(el.dataset.tpOpen, el);
            });
        });
    }

    // 시공 목표 총액(천원). 행이 없거나 아직 못 받았으면 null — 0 으로 돌려주면 '목표 0원'과 구분이 안 된다.
    function getConstructionTargetThousand() {
        const t = shownState().targets;
        if (!t || !t.construction.rows.length) return null;
        return t.construction.totalThousand;
    }

    // null 이면 도넛을 '목표 미등록'으로 그린다. ERP 시공 실적은 있는데 목표가 없는 달에
    // ERP 장애용 수동 공정률로 대신 채우면, 아무 관계없는 숫자가 아무 티 없이 도넛이 된다.
    // 안쪽 링(정산 / 정산 목표). 상태를 나눠 돌려준다 — 넷은 화면에서 서로 다른 말로 보여야 한다.
    //   hidden   : 대체값 화면(ERP 시공 실적 없음) — 정산 자체를 안 받았다
    //   nodata   : 정산 행 또는 목표를 불러오지 못함 → '-'
    //   notarget : 정산 목표 행이 0개 → '미등록'
    //   ok       : value 에 % (시공과 같이 0~100 으로 자른다)
    function getSettlementPercent() {
        if (!shownState().settlementEnabled) return { state: 'hidden' };
        const s = shownState().settlement;
        const t = shownState().targets;
        if (!s || !t) return { state: 'nodata' };
        if (!t.settlement.rows.length) return { state: 'notarget' };
        // 100%에서 자르지 않는다 — 계획을 얼마나 넘겼는지가 다음 달 계획을 고치는 근거다(링은 100%에서 가득 찬다)
        const value = Math.max(0, Math.round((s.totalThousand / t.settlement.totalThousand) * 1000) / 10);
        return { state: 'ok', value };
    }

    function getTotalProgressPercent() {
        if (!shownState().actualFromErp) {
            return Math.max(0, Math.min(100, Number(shownState().totalProgress) || 0));
        }
        const actual = Number(shownState().actualAmountThousand);
        const target = getConstructionTargetThousand();
        if (target === null || !Number.isFinite(actual)) return null;
        // 정산과 같은 이유로 100%에서 자르지 않는다. ERP 장애용 수동 공정률(위)은 사람이 넣는 값이라 0~100 그대로 둔다
        return Math.max(0, Math.round((actual / target) * 1000) / 10);
    }

    function formatKpiUpdatedAt(value) {
        const raw = String(value || '').trim();
        if (!raw) return JUN_DATA_UPDATED;
        const dt = new Date(raw);
        if (Number.isNaN(dt.getTime())) return raw;
        const yyyy = dt.getFullYear();
        const mm = String(dt.getMonth() + 1).padStart(2, '0');
        const dd = String(dt.getDate()).padStart(2, '0');
        const hh = String(dt.getHours()).padStart(2, '0');
        const min = String(dt.getMinutes()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
    }

    // 응답은 왔는데 시공 실적(split.construction)이 없을 때 쓰는 대체값 경로.
    // 60초마다 다시 부르므로, 앞선 성공이 남긴 ERP 값(시공 실적·상세·정산)을 여기서 걷어내지 않으면
    // '(ERP)' 딱지를 단 채 옛 숫자가 계속 도넛이 된다. 첫 화면과 같은 내장 대체값으로 되돌린다.
    // (fetch 자체가 실패한 경우는 기존대로 마지막으로 받은 값을 유지한다 — 일시 장애로 도넛이 흔들리지 않게)
    function resetErpMonthlyKpiToFallback() {
        totalProgressState.actualAmountThousand = JUN_TOTAL_ACTUAL_AMT;
        totalProgressState.actualFromErp = false;
        totalProgressState.actualDetailText = `(계획 ${JUN_PLAN_ACTUAL_AMT.toLocaleString('ko-KR')} + 계획외 ${JUN_EXTRA_ACTUAL_AMT.toLocaleString('ko-KR')}천원)`;
        totalProgressState.updatedAt = JUN_DATA_UPDATED;
        totalProgressState.sourceLabel = '';
        totalProgressState.breakdown = null;
        totalProgressState.settlement = null;
        totalProgressState.settlementEnabled = false;
        totalProgressState.erpMonth = '';
        totalProgressState.periodFrom = '';
        totalProgressState.periodTo = '';
    }

    function applyErpMonthlyKpi(data) {
        if (!data || typeof data !== 'object') return false;
        const split = data.split && typeof data.split === 'object' ? data.split : null;
        // 도넛의 분자는 시공 실적이다 — 월간 목표가 시공분만이라 준공 보정이 섞인 monthlyRevenue 와는 기준이 다르다.
        // split.construction 이 없으면(옛 ERP·합계 불일치) monthlyRevenue 로 대신 채우지 않는다:
        // 틀린 정의의 숫자가 화면에서 아무 티 없이 도넛이 되기 때문이다. ERP 실패와 같은 대체값 경로로 보낸다.
        const construction = normalizeBreakdown(split && split.construction);
        if (!construction) return false;

        // split.month 는 split 기간의 달이다(지금은 달력 월이라 data.label 과 같다. 옛 ERP 금요일 기준일 땐 어긋났다) —
        // split.month 가 있으면 제목도 그 달로 쓴다(그 달 목표를 불러오면 관리자가 정한 라벨로 다시 덮인다)
        const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(split.month || '')) ? split.month : '';
        totalProgressState.erpMonth = month;
        totalProgressState.periodFrom = month ? toDateStrings([split.from])[0] || '' : '';
        totalProgressState.periodTo = month ? toDateStrings([split.to])[0] || '' : '';
        totalProgressState.label = month
            ? `${Number(month.slice(5, 7))}월`
            : String(data.label || totalProgressState.label || '6월').trim();
        totalProgressState.actualAmountThousand = construction.totalThousand;
        totalProgressState.actualFromErp = true;
        totalProgressState.actualDetailText = '';
        totalProgressState.updatedAt = formatKpiUpdatedAt(data.updatedAt);
        totalProgressState.sourceLabel = '(ERP)';
        totalProgressState.breakdown = construction;
        totalProgressState.settlement = normalizeSettlement(split.settlement);
        totalProgressState.settlementEnabled = true;
        return true;
    }

    function toDayNumbers(value) {
        if (!Array.isArray(value)) return [];
        return value.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 31);
    }

    // 'YYYY-MM-DD' 모양만 남긴다 — 화면(innerHTML)에 찍히는 값이라 태그가 될 문자열이 들어올 자리를 남기지 않는다
    function toDateStrings(value) {
        if (!Array.isArray(value)) return [];
        return value.map((v) => String(v || '')).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
    }

    // 서버가 이미 모양을 맞춰 보내지만, 여기서도 총액을 '행의 합'으로 다시 만든다.
    // 도넛에 찍히는 숫자와 표에 보이는 행이 같은 배열에서 나와야 둘이 갈라질 자리가 없다.
    function normalizeBreakdown(raw) {
        // 행이 0개인 것과 상세가 아예 없는 것은 다른 상황이다(전자는 '이번 달 실적 없음',
        // 후자는 '못 불러옴') — 여기서 뭉개면 화면이 둘을 같은 말로 설명하게 된다.
        if (!raw || !Array.isArray(raw.rows)) return null;
        const rows = raw.rows.map((r) => ({
            jijungNo: String(r.jijungNo || ''),
            name: String(r.name || ''),
            amountThousand: Number(r.amountThousand) || 0,
            // 아래에서 innerHTML로 들어가는 값이라 여기서 숫자로 못 박는다.
            // 서버(app/api/erp.py)가 이미 1~31 정수로 걸러 보내지만, 태그로 해석될 수 있는
            // 문자열이 이 경로로 들어올 자리를 아예 남기지 않는다.
            days: toDayNumbers(r.days),
            nightDays: toDayNumbers(r.nightDays),
            // 옛 ERP(금요일 기준)는 기간이 달을 넘나들어 전체 날짜가 필요했다(더 옛 ERP면 빈 배열 → days 로 그림)
            dates: toDateStrings(r.dates),
            nightDates: toDateStrings(r.nightDates),
            // 시공 담당별(ERP 공사이력.담당공무_id). null = 옛 ERP 이거나 합이 안 맞아 중계가 버린 행 → 옛 규칙으로 나눈다
            managers: Array.isArray(r.managers)
                ? r.managers.map((m) => ({
                    name: String(m.name || ''),
                    amountThousand: Number(m.amountThousand) || 0,
                    dates: toDateStrings(m.dates),
                    nightDates: toDateStrings(m.nightDates),
                }))
                : null,
        }));
        return { rows, totalThousand: rows.reduce((sum, r) => sum + r.amountThousand, 0) };
    }

    // 정산(끊은 계산서) 행. 총액은 여기서도 '행의 합'으로 다시 만든다 — 캡션 숫자와 팝업 합계가 같은 배열에서 나오게.
    function normalizeSettlement(raw) {
        // 0건('이번 달 계산서 없음')과 상세 없음('못 불러옴')을 구분한다 — normalizeBreakdown 과 같은 이유
        if (!raw || !Array.isArray(raw.rows)) return null;
        const rows = raw.rows.filter((r) => r && typeof r === 'object').map((r) => {
            const day = toDayNumbers([r.day]);
            return {
                jijungNo: String(r.jijungNo || ''),
                name: String(r.name || ''),
                kind: String(r.kind || ''),
                // innerHTML 로 들어가는 값이라 숫자로 못 박는다(서버가 이미 걸렀어도 자리를 남기지 않는다)
                day: day.length ? day[0] : null,
                date: toDateStrings([r.date])[0] || '',
                amountThousand: Number(r.amountThousand) || 0,
                // 정산 담당(ERP 수주.정산담당자_id). '' = 정산 미지정, null = 옛 ERP → 옛 규칙(목표 행 → 계획외 지정)
                manager: typeof r.manager === 'string' ? r.manager : null,
            };
        });
        return { rows, totalThousand: rows.reduce((sum, r) => sum + r.amountThousand, 0) };
    }

    function applyMonthlyProgressConfig(data) {
        const cfg = data && data.data ? data.data : data;
        if (!cfg || typeof cfg !== 'object') return false;
        const progress = Number(cfg.total_progress);
        if (cfg.label) totalProgressState.label = String(cfg.label).trim();
        if (Number.isFinite(progress)) totalProgressState.totalProgress = progress;
        totalProgressState.targets = normalizeTargets(cfg.targets);
        if (Array.isArray(cfg.managers)) totalProgressState.managers = cfg.managers.map((m) => String(m || '').trim()).filter(Boolean);
        if (Array.isArray(cfg.unplannedAssignments)) {
            totalProgressState.unplannedOwner = toUnplannedOwner(cfg.unplannedAssignments);
        }
        return true;
    }

    // 계획외 지정 [{jijungNo, manager}] → Map(지중No → 담당). 도넛과 연간 표가 같은 변환을 거친다
    function toUnplannedOwner(list) {
        return new Map((Array.isArray(list) ? list : [])
            .filter((a) => a && typeof a === 'object')
            .map((a) => [String(a.jijungNo || '').trim(), String(a.manager || '').trim()])
            .filter(([no, m]) => no && m));
    }

    // 목표 행. 서버는 총액을 보내지 않는다 — 여기서 '행의 합'으로 만들어 도넛 분모와 팝업 합계가 같은 배열에서 나오게 한다.
    function normalizeTargets(raw) {
        // targets 가 없는 응답(옛 서버)은 '행 0개'가 아니라 '못 받음'이다 — 목표 미등록으로 말하면 없는 사실을 말하는 것
        if (!raw || typeof raw !== 'object') return null;
        const one = (list) => {
            const rows = (Array.isArray(list) ? list : [])
                .filter((r) => r && typeof r === 'object')
                .map((r) => ({
                    jijungNo: String(r.jijungNo || ''),
                    name: String(r.name || ''),
                    amountThousand: Number(r.amountThousand) || 0,
                    manager: String(r.manager || '').trim(),
                }));
            return { rows, totalThousand: rows.reduce((sum, r) => sum + r.amountThousand, 0) };
        };
        return { construction: one(raw.construction), settlement: one(raw.settlement) };
    }

    // 담당자별 진척(한 종류: 시공 또는 정산).
    //   목표           = 그 담당자 목표 행의 합
    //   실적           = 목표 행의 공사(지중No) 실적 + 관리자가 그 담당자에게 지정한 계획외 공사 실적 → % 는 이것 / 목표
    //                    (2026-10-13 요청: '+ 계획외'를 따로 적으니 금액이 눈에 안 들어온다 → 실적에 합침.
    //                     대가: %가 '계획을 얼마나 지켰나'가 아니라 '목표 대비 얼마나 일했나'가 된다)
    //   계획외(남은 것) = 담당도 목표도 없는 실적 → unplannedThousand, '계획외 실적' 줄 (붙일 담당자가 없어 따로 남긴다)
    //   ⚠️ 시공 실적은 예외(2026-10-29): 행에 managers(ERP 공사이력.담당공무_id 로 나눈 몫)가 있으면 그 담당 칸으로만 간다.
    //      목표 행 담당·계획외 지정은 보지 않는다 — 시공 담당은 ERP 한 곳에서 정해야 공무 화면과 숫자가 같다.
    //      목표 행 담당과 ERP 담당이 다르면 목표는 목표 행 담당에, 실적은 ERP 담당에 붙는다(%가 낮게 보이는 쪽이 목표 행을 고칠 신호).
    //      그래서 계획외 지정(공사 하나에 한 명)은 사실상 정산 전용이다 — 시공·정산을 한 명에게 묶으면 정산 담당에게 시공이 딸려갔다.
    //   ⚠️ 정산 실적도 같다: 행에 manager(ERP 수주.정산담당자_id)가 있으면 그 칸으로만 간다. 둘 다 오면 이 화면은 담당을 판단하지 않고
    //      ERP 가 정한 대로 그리기만 한다 — 아래 '목표 행 → 계획외 지정' 규칙은 옛 ERP 응답(담당 칸 없음)을 위한 것이다.
    //   ('' 칸 = 담당 칸이 생기기 전에 넣은 옛 미지정 행. 새 행은 담당 없이 못 들어온다)
    // 어느 실적 행도 버리지 않으므로 '담당자 칸들 + 계획외 실적' = actual.totalThousand(도넛 캡션 숫자)다.
    // actual 이 null(못 받음)이면 실적은 null 로 둔다 — 0 으로 두면 '이번 달 실적 0'과 구분이 안 된다.
    // 칸마다 금액뿐 아니라 그 금액을 만든 행 목록(targetRows·actualRows)도 담는다 — 담당자별 상세 팝업은 이 목록을 그대로 그린다.
    // 금액은 목록의 합으로만 만들므로 '막대 숫자 = 팝업 합계'가 계산이 아니라 구조로 보장된다(규칙이 이 함수 하나에만 산다).
    function buildManagerProgress(target, actual, unplannedOwner) {
        const ownerByNo = new Map(target.rows.map((r) => [r.jijungNo, r.manager]));
        const buckets = new Map();
        const bucket = (name) => {
            if (!buckets.has(name)) buckets.set(name, { targetRows: [], actualRows: [] });
            return buckets.get(name);
        };
        target.rows.forEach((r) => { bucket(r.manager).targetRows.push(r); });
        const unplannedRows = [];
        if (actual) {
            actual.rows.forEach((r) => {
                if (Array.isArray(r.managers)) {
                    // 몫마다 그 담당의 금액·날짜만 담은 행으로 쪼갠다 — 담당자 상세 팝업이 이 행을 그대로 그린다. '' = 담당 미지정 칸
                    r.managers.forEach((m) => {
                        bucket(m.name).actualRows.push({ ...r, amountThousand: m.amountThousand, dates: m.dates, nightDates: m.nightDates, days: [], nightDays: [] });
                    });
                    return;
                }
                if (typeof r.manager === 'string') {
                    // 정산 행: 그 공사의 정산 담당 칸으로만 간다('' = 담당 미지정 칸)
                    bucket(r.manager).actualRows.push(r);
                    return;
                }
                // 목표 행이 우선이다 — 같은 공사가 목표에도 있고 계획외 지정에도 남아 있으면 계획분으로만 센다(두 번 세지 않게)
                if (ownerByNo.has(r.jijungNo)) bucket(ownerByNo.get(r.jijungNo)).actualRows.push(r);
                else if (unplannedOwner.has(r.jijungNo)) bucket(unplannedOwner.get(r.jijungNo)).actualRows.push(r);
                else unplannedRows.push(r);
            });
        }
        buckets.forEach((b) => {
            b.targetThousand = sumThousand(b.targetRows);
            b.actualThousand = actual ? sumThousand(b.actualRows) : null;
        });
        return { buckets, unplannedRows, unplannedThousand: actual ? sumThousand(unplannedRows) : null };
    }

    function sumThousand(rows) {
        return rows.reduce((sum, r) => sum + r.amountThousand, 0);
    }

    // 한 종류(시공/정산)의 담당자별 진척. 그래프와 상세 팝업이 둘 다 이 호출을 거친다 — 입력(실적 원본)이 갈리지 않게.
    // 대체값 화면(ERP 시공 실적 없음)에선 breakdown 이 null, 정산을 안 받는 화면에선 정산 실적이 null 이다.
    function getManagerProgress(kind) {
        const st = shownState();
        const t = st.targets;
        if (!t) return null;
        const actual = kind === 'construction'
            ? st.breakdown
            : (st.settlementEnabled ? st.settlement : null);
        return buildManagerProgress(t[kind], actual, st.unplannedOwner);
    }

    // 받아오기만 한다(적용은 부른 쪽이). 실패는 { ok:false } — 400 과 503 을 화면에선 같은 '못 불러옴'으로 그린다
    async function fetchJson(url) {
        try {
            const res = await fetch(url);
            if (!res.ok) return { ok: false, status: res.status };
            return { ok: true, data: await res.json() };
        } catch (_e) {
            return { ok: false, status: 0 };
        }
    }

    // 목표는 화면이 보는 달(ERP split.month)로 부른다 — 실적과 목표가 같은 달을 보게 한다.
    // month 가 비면(옛 ERP·대체값) 서버 기본(달력 월)으로 부른다.
    function monthlyProgressConfigUrl(month) {
        return month ? `${MONTHLY_PROGRESS_CONFIG_API}?month=${encodeURIComponent(month)}` : MONTHLY_PROGRESS_CONFIG_API;
    }

    // 실적을 먼저 받아 달을 정하고, 그 달의 목표를 받은 뒤 한 번만 그린다(새 달 실적 / 옛 달 목표가 잠깐 그려지지 않게).
    // 이 함수가 받는 건 항상 이번 달이다(2026-11-13 연간 PR-4 Q1). 60초마다 부른다.
    // 지난달 보기(2026-12-03)는 새 요청 없이 연간 원본에서 꺼내 그린다 — shownState() 참고
    async function loadTotalProgressHome() {
        const current = await fetchJson(ERP_MONTHLY_KPI_API);
        // 응답은 왔는데 시공 실적이 없으면 대체값, fetch 실패면 마지막 값 유지(일시 장애로 도넛이 흔들리지 않게 — 백로그 B안 범위)
        if (current.ok && !applyErpMonthlyKpi(current.data)) resetErpMonthlyKpiToFallback();

        const month = totalProgressState.erpMonth;
        const cfg = await fetchJson(monthlyProgressConfigUrl(month));
        if (cfg.ok && applyMonthlyProgressConfig(cfg.data)) {
            targetsMonth = month;
        } else if (targetsMonth !== month) {
            // 같은 달이면 마지막 목표를 유지(일시 장애로 흔들리지 않게), 다른 달이면 비운다 — 다른 달 계획을 이 달 계획으로 그리지 않게
            totalProgressState.targets = null;
        }
        // live 상태는 지난달을 보는 중에도 계속 갱신한다 — 그리기는 shownState() 라 화면은 보던 달 그대로
        checkMonthViewReturn();
        renderTotalProgressChartHome();

        // 연간 표의 해는 ERP 가 정한 이번 달에서 온다(브라우저 시계로 정하지 않는다).
        // 처음 알게 됐거나 해가 바뀌었으면(새해 첫 주) 5분을 기다리지 않고 바로 부른다
        const year = month.slice(0, 4);
        if (year && year !== yearTableState.requested) {
            loadYearTableHome();
        } else if (!year && !yearTableState.grid && !yearTableState.error) {
            // 해를 모른다(옛 ERP·도넛이 대체값) — 연간 표를 부르지 않고 실패 문구. 도넛이 회복되면 위 분기가 부른다
            yearTableState.error = '연간 실적을 불러오지 못했습니다.';
            renderYearTableHome();
        }
    }

    // ══════════ 연간 표 (2026-11-13, 연간 PR-4) ══════════
    // 실적(ERP ?year=)과 목표(대시보드 ?year=)를 **둘 다** 받아야 적용한다 — 계획만 새것·실적은 옛것인 반쪽 표를 만들지 않는다.
    async function loadYearTableHome() {
        const year = (totalProgressState.erpMonth || '').slice(0, 4) || yearTableState.year;
        if (!year) return;
        yearTableState.requested = year;
        const seq = ++yearTableState.seq;
        const [kpi, cfg] = await Promise.all([
            fetchJson(`${ERP_MONTHLY_KPI_API}?year=${encodeURIComponent(year)}`),
            fetchJson(`${MONTHLY_PROGRESS_CONFIG_API}?year=${encodeURIComponent(year)}`),
        ]);
        // 늦게 끝난 옛 요청이 새 요청 결과를 덮지 않게
        if (seq !== yearTableState.seq) return;
        let grid = null;
        try {
            grid = kpi.ok && cfg.ok ? buildYearGridFromResponses(kpi.data, cfg.data, year) : null;
        } catch (e) {
            // 예상 못 한 모양으로 계산이 터지면 '불러오는 중...'에 영원히 멈추지 않게 실패로 그린다
            console.warn('[yearTable] 칸 계산 실패', e);
        }
        if (grid) {
            yearTableState.year = year;
            yearTableState.grid = grid;
            const now = new Date();
            const pad = (n) => String(n).padStart(2, '0');
            yearTableState.raw = {
                year,
                kpiMonths: kpi.data.months,
                cfgMonths: cfg.data.data.months,
                managers: (Array.isArray(cfg.data.data.managers) ? cfg.data.data.managers : [])
                    .map((n) => String(n || '').trim()).filter(Boolean),
                // 연간 응답에는 updatedAt 이 없다 — 이 브라우저가 받은 시각을 지난달 화면의 '최신화'로 쓴다
                receivedAt: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`,
            };
            yearTableState.error = '';
            yearTableState.staleSince = '';
        } else if (yearTableState.grid) {
            // 갱신 실패 — 직전 표를 지우지 않는다(빈 표로 바꾸면 '실적 없음'과 구분되지 않는다). 언제부터 낡았는지 한 줄만.
            // 계획 칸도 0 으로 그리지 않는다: 목표(config)만 실패해도 같은 처리
            if (!yearTableState.staleSince) {
                const now = new Date();
                yearTableState.staleSince = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
            }
        } else {
            yearTableState.error = '연간 실적을 불러오지 못했습니다.';
        }
        renderYearTableHome();
        // ‹ 를 누를 수 있는 달이 바뀌었을 수 있고(첫 로드), 지난달을 보는 중이면 그 달 숫자도 새 응답으로(5분 갱신)
        renderTotalProgressChartHome();
    }

    // 응답 모양 검사 + 칸 계산. 하나라도 어긋나면 null(→ 실패로 그림) — 중계가 이미 검사하지만 12달·순서는 여기서도 본다
    function buildYearGridFromResponses(kpiData, cfgData, year) {
        const kpiMonths = kpiData && kpiData.year === year && Array.isArray(kpiData.months) ? kpiData.months : null;
        const cfg = cfgData && cfgData.data ? cfgData.data : null;
        const cfgMonths = cfg && cfg.year === year && Array.isArray(cfg.months) ? cfg.months : null;
        if (!kpiMonths || !cfgMonths || kpiMonths.length !== 12 || cfgMonths.length !== 12) return null;
        for (let i = 0; i < 12; i++) {
            const m = `${year}-${String(i + 1).padStart(2, '0')}`;
            if (!kpiMonths[i] || kpiMonths[i].month !== m || !cfgMonths[i] || cfgMonths[i].month !== m) return null;
        }
        const managers = Array.isArray(cfg.managers) ? cfg.managers.map((n) => String(n || '').trim()).filter(Boolean) : [];
        return buildYearGrid(kpiMonths, cfgMonths, managers);
    }

    // 1~12월 칸. 달마다 도넛과 **같은 함수**(normalize* + toUnplannedOwner + buildManagerProgress)를 그대로 돌린다 —
    // 담당 귀속 규칙은 home.js 한 벌뿐(중계가 담당×월 합계를 따로 만들면 규칙이 두 벌이 된다 — 10/14 기각 구조).
    // '담당 미지정' 행 = '' 칸(ERP 담당 미지정·옛 미지정 목표 행) + unplannedRows(담당도 목표도 없는 실적, 옛 ERP 규칙).
    // 이 행이 있어야 담당 행의 합이 합계와 같다(빠지면 '덜 했다'로 읽힌다, 2026-10-12).
    // 칸 값은 천원. plan=null: 그 달 목표 행 0개 / actual=null: 미래 달 / failed: 완료·진행 달인데 그 종류 실적이 없음(중계가 버린 칸)
    function buildYearGrid(kpiMonths, cfgMonths, managers) {
        const UNASSIGNED = '\u0000미지정'; // 담당 이름과 겹칠 수 없는 열쇠
        const grid = { nowIndex: kpiMonths.findIndex((km) => km['상태'] === '진행중') };
        ['construction', 'settlement'].forEach((kind) => {
            const blank = () => Array.from({ length: 12 }, () => ({ plan: 0, actual: 0 }));
            const byName = new Map(managers.map((n) => [n, blank()]));
            const add = (name, i, plan, actual) => {
                if (!byName.has(name)) byName.set(name, blank());
                const c = byName.get(name)[i];
                c.plan += plan;
                c.actual += actual;
            };
            const months = kpiMonths.map((km, i) => {
                const targets = normalizeTargets(cfgMonths[i].targets);
                const target = targets ? targets[kind] : { rows: [], totalThousand: 0 };
                const future = km['상태'] === '미래';
                const split = km.split && typeof km.split === 'object' ? km.split : null;
                const actual = future || !split ? null
                    : (kind === 'construction' ? normalizeBreakdown(split.construction) : normalizeSettlement(split.settlement));
                const pg = buildManagerProgress(target, actual, toUnplannedOwner(cfgMonths[i].unplannedAssignments));
                pg.buckets.forEach((b, name) => add(name || UNASSIGNED, i, b.targetThousand, b.actualThousand || 0));
                if (actual) add(UNASSIGNED, i, 0, sumThousand(pg.unplannedRows));
                return {
                    hasPlan: target.rows.length > 0,
                    hasActual: !!actual,
                    failed: !future && !actual,
                    now: km['상태'] === '진행중',
                    srcPlan: target.totalThousand,
                    srcActual: actual ? actual.totalThousand : null,
                };
            });
            if (!byName.has(UNASSIGNED)) byName.set(UNASSIGNED, blank());
            // 담당 행은 '그 달 목표가 있으면' 몫이 없어도 0 — '—'는 목표 행이 없는 달·미래 달만
            const shape = (cells) => cells.map((c, i) => ({
                plan: months[i].hasPlan ? c.plan : null,
                actual: months[i].hasActual ? c.actual : null,
                failed: months[i].failed,
            }));
            // 행 순서: 담당자 목록 순 → 목록 밖 이름(가나다 — 목록에서 빠진 옛 담당자) → 담당 미지정
            const extra = [...byName.keys()].filter((n) => n !== UNASSIGNED && !managers.includes(n)).sort((a, b) => a.localeCompare(b, 'ko'));
            const rows = [...managers, ...extra, UNASSIGNED].map((name) => {
                const cells = shape(byName.get(name));
                return { name: name === UNASSIGNED ? '' : name, cells, ...yearRowTotals(cells) };
            });
            // 합계 행 = 담당 행들의 합(같은 배열에서 파생). 원본 합과 다르면 규칙 어딘가에서 행이 새거나 두 번 세어진 것 —
            // 화면에 띄우지 않고 개발자용 흔적만 남긴다
            const totalCells = months.map((m, i) => {
                const plan = m.hasPlan ? rows.reduce((s, r) => s + r.cells[i].plan, 0) : null;
                const actual = m.hasActual ? rows.reduce((s, r) => s + r.cells[i].actual, 0) : null;
                if ((m.hasPlan && plan !== m.srcPlan) || actual !== m.srcActual) {
                    console.warn('[yearTable] 담당 합 ≠ 합계', kpiMonths[i].month, kind,
                        { plan, srcPlan: m.srcPlan, actual, srcActual: m.srcActual });
                }
                return { plan, actual, failed: m.failed };
            });
            grid[kind] = { rows, total: { cells: totalCells, ...yearRowTotals(totalCells) } };
        });
        return grid;
    }

    // 합계 열: 계획 = 목표 행이 있는 달의 계획 합, 실적 = 완료·진행 달 실적 합. 해당 칸이 하나도 없으면 null
    function yearRowTotals(cells) {
        const sum = (key) => {
            const vals = cells.map((c) => c[key]).filter((v) => v !== null);
            return vals.length ? vals.reduce((s, v) => s + v, 0) : null;
        };
        return { totalPlan: sum('plan'), totalActual: sum('actual') };
    }

    function readYearTableOpen(kind) {
        try { return window.localStorage.getItem(YEAR_TABLE_OPEN_KEY[kind]) === '1'; } catch (_e) { return false; }
    }
    function writeYearTableOpen(kind, open) {
        try {
            if (open) window.localStorage.setItem(YEAR_TABLE_OPEN_KEY[kind], '1');
            else window.localStorage.removeItem(YEAR_TABLE_OPEN_KEY[kind]);
        } catch (_e) { /* 저장 못 해도 이번 화면에선 누른 대로 — 새로고침하면 접힘 */ }
    }
    // 저장소를 못 쓰는 브라우저에서도 누른 대로 보이게 화면용 사본을 따로 둔다. 5분·60초 갱신은 이 값을 건드리지 않는다
    const yearTableOpen = { construction: readYearTableOpen('construction'), settlement: readYearTableOpen('settlement') };

    function toggleYearTableKind(kind) {
        if (!Object.prototype.hasOwnProperty.call(yearTableOpen, kind)) return;
        yearTableOpen[kind] = !yearTableOpen[kind];
        writeYearTableOpen(kind, yearTableOpen[kind]);
        renderYearTableHome();
    }

    // 백만원 = 천원 ÷ 1000 을 **찍을 때만** 반올림(Q7) — 더하기는 전부 천원으로 끝낸 뒤다.
    // 그래서 화면 칸을 손으로 더하면 합계와 ±1백만원 어긋날 수 있다(칸에 마우스를 올리면 천원 값).
    function fmtMillion(thousand) {
        return Math.round(thousand / 1000).toLocaleString('ko-KR');
    }
    function fmtThousandTitle(v) {
        return v === null ? '—' : `${v.toLocaleString('ko-KR')}천원`;
    }

    // 표 칸과 그래프 막대가 같은 함수로 마우스 문구를 만든다 — 문구·숫자가 갈라질 자리를 없앤다(PR-5 Q6)
    function yearCellTitle(c) {
        return c.failed ? '이 달 실적을 불러오지 못했습니다' : `계획 ${fmtThousandTitle(c.plan)} / 실적 ${fmtThousandTitle(c.actual)}`;
    }

    function yearCellHtml(c, isNow) {
        const plan = c.plan === null ? '<span class="yt-dim">—</span>' : fmtMillion(c.plan);
        const actual = c.failed ? '<span class="yt-fail">!</span>'
            : (c.actual === null ? '<span class="yt-dim">—</span>' : fmtMillion(c.actual));
        // 실행률 배경색(초록/빨강)은 2026-11-18에 뺐다 — 규칙이 화면에 없고 진행 중인 달은 늘 빨강이었다.
        // 진행 중인 달 테두리(yt-now)는 색이 아니라 위치 표시라 남긴다
        const title = yearCellTitle(c);
        return `<td class="yt-c${isNow ? ' yt-now' : ''}" title="${escapeHtml(title)}">` +
            `<div class="yt-p">${plan}</div><div class="yt-a">${actual}</div></td>`;
    }

    // 합계 열: 연간 계획 합 / 누적 실적 합
    function yearTotalCellHtml(totalPlan, totalActual) {
        const v = (x) => (x === null ? '<span class="yt-dim">—</span>' : fmtMillion(x));
        return `<td class="yt-c yt-sum" title="${escapeHtml(`계획 ${fmtThousandTitle(totalPlan)} / 실적 ${fmtThousandTitle(totalActual)}`)}">` +
            `<div class="yt-p">${v(totalPlan)}</div><div class="yt-a">${v(totalActual)}</div></td>`;
    }

    // 연간 표 그리기. 5분 데이터가 왔을 때와 접힘 단추를 눌렀을 때만 부른다(도넛 60초 갱신은 부르지 않는다)
    function renderYearTableHome() {
        const bodyEl = document.getElementById('planActualBody');
        if (!bodyEl) return;
        const st = yearTableState;
        const yearEl = document.getElementById('planActualYear');
        if (yearEl) yearEl.textContent = st.year ? `${st.year}년` : '';
        const noticeEl = document.getElementById('planActualNotice');
        if (noticeEl) {
            const parts = [];
            if (st.grid && st.staleSince) parts.push(`갱신 실패 ${st.staleSince}(직전 값) · 5분 뒤 다시 시도합니다`);
            // 칸의 '!'는 전자칠판에서 마우스를 못 올려 설명이 안 보인다 — 어느 달 무엇이 빠졌는지 글로 한 줄 띄운다
            if (st.grid) {
                [['construction', '시공'], ['settlement', '정산']].forEach(([kind, label]) => {
                    const months = st.grid[kind].total.cells.map((c, i) => (c.failed ? `${i + 1}월` : '')).filter(Boolean);
                    if (months.length) parts.push(`${months.join('·')} ${label}을 불러오지 못함`);
                });
            }
            noticeEl.style.display = parts.length ? '' : 'none';
            noticeEl.textContent = parts.join(' / ');
        }
        if (!st.grid) {
            // '—'(아직 안 온 달)와 다른 모양으로 — 표 자체가 없다
            bodyEl.innerHTML = st.error
                ? `<div class="yt-error">${escapeHtml(st.error)}</div>`
                : '<div class="text-muted small">불러오는 중...</div>';
            return;
        }
        const grid = st.grid;
        const nowIdx = grid.nowIndex;
        const head = '<thead><tr><th class="yt-k">구분<span>계획 / 실적</span></th>' +
            Array.from({ length: 12 }, (_, i) =>
                `<th class="${i === nowIdx ? 'yt-now' : ''}">${i + 1}월${i === nowIdx ? '<span>진행</span>' : ''}</th>`).join('') +
            '<th class="yt-sum">합계</th></tr></thead>';
        const cellsHtml = (cells) => cells.map((c, i) => yearCellHtml(c, i === nowIdx)).join('');
        const kindRows = (kind, label) => {
            const k = grid[kind];
            const open = yearTableOpen[kind];
            // 합계 행이 접힘 단추를 겸한다 — 펼쳐도 단추 자리가 움직이지 않게 합계를 그 종류 맨 위에 둔다
            const totalRow = `<tr class="yt-total ${kind}"><th class="yt-k">` +
                `<button type="button" class="yt-toggle" data-yt-toggle="${kind}" aria-expanded="${open}">${open ? '▾' : '▸'} ${label} 합계</button></th>` +
                cellsHtml(k.total.cells) + yearTotalCellHtml(k.total.totalPlan, k.total.totalActual) + '</tr>';
            if (!open) return totalRow;
            return totalRow + k.rows.map((r) =>
                `<tr class="yt-mgr ${kind}${r.name ? '' : ' unassigned'}"><th class="yt-k">${escapeHtml(r.name || '담당 미지정')}</th>` +
                cellsHtml(r.cells) + yearTotalCellHtml(r.totalPlan, r.totalActual) + '</tr>').join('');
        };
        // 열 틀 고정(PR-5): 그래프가 같은 CSS 변수로 같은 열 틀을 쓴다 — 막대가 바로 위 월 열 아래 선다
        const colgroup = '<colgroup><col class="yt-col-k">' + '<col>'.repeat(12) + '<col class="yt-col-sum"></colgroup>';
        bodyEl.innerHTML = `<table class="yt-table">${colgroup}${head}<tbody>${kindRows('construction', '시공')}${kindRows('settlement', '정산')}</tbody></table>`;
        // 표와 같은 호출로 그래프를 그린다 — 표와 그래프가 다른 순간의 grid를 보일 자리가 없다.
        // 접힘 클릭 때도 다시 그려지지만 그래프는 합계만 써서 모양이 안 바뀐다(Q4)
        renderYearGraphHome();
    }

    // ── 연간 표 하단 그래프 (2026-11-13 연간 PR-5) ──
    // 순수 함수: 표의 합계 칸(grid[kind].total.cells)만 읽는다 — 새 합산 없음.
    // 미래·실패 달을 0 높이 막대로 그리면 에러 없이 '이 달 0원'으로 읽힌다(조용한 절단 계열) —
    // 그래서 pct는 '막대 없음'이면 null 이고, 0원(진짜 0)일 때만 0 이다. 렌더는 null이면 div 자체를 안 만든다
    function buildYearGraph(grid) {
        const kinds = ['construction', 'settlement'];
        const values = [];
        kinds.forEach((kind) => grid[kind].total.cells.forEach((c) => {
            if (c.plan !== null) values.push(c.plan);
            if (!c.failed && c.actual !== null) values.push(c.actual);
        }));
        // 시공·정산 같은 눈금(Q3). 상한을 자르지 않는다 — 큰 달이 거짓 높이가 되므로 최대 막대가 꼭대기에 닿게 둔다
        const max = values.length ? Math.max(0, ...values) : 0;
        const pct = (v) => (v === null || max === 0 ? null : Math.max(0, v) / max * 100);
        const bar = (c) => ({
            plan: c.plan,
            actual: c.failed ? null : c.actual,
            failed: !!c.failed,
            planPct: pct(c.plan),
            actualPct: c.failed ? null : pct(c.actual),
            title: yearCellTitle(c),
        });
        const slots = Array.from({ length: 12 }, (_, i) => ({
            now: i === grid.nowIndex,
            construction: bar(grid.construction.total.cells[i]),
            settlement: bar(grid.settlement.total.cells[i]),
        }));
        return { max, slots };
    }

    function renderYearGraphHome() {
        const el = document.getElementById('planActualGraph');
        if (!el) return;
        const grid = yearTableState.grid;
        // 표 전체 실패면 그래프를 숨긴다 — 빈 축만 남기면 '전부 0'으로 읽힌다(Q5)
        if (!grid) {
            el.style.display = 'none';
            el.innerHTML = '';
            return;
        }
        const g = buildYearGraph(grid);
        const barHtml = (b, kind, label) => {
            let inner = '';
            if (b.planPct !== null) inner += `<div class="yg-plan" style="height:${b.planPct.toFixed(2)}%"></div>`;
            if (b.actualPct !== null) inner += `<div class="yg-act" style="height:${b.actualPct.toFixed(2)}%"></div>`;
            if (b.failed) inner += '<div class="yg-fail">!</div>';
            return `<div class="yg-bar ${kind}" title="${escapeHtml(`${label} ${b.title}`)}">${inner}</div>`;
        };
        const legend = '<div class="yg-legend">' +
            '<div><i class="yg-sw construction"></i>시공 <i class="yg-sw settlement"></i>정산</div>' +
            '<div><i class="yg-sw plan"></i>계획(옅게)</div>' +
            (g.max > 0 ? `<div class="yg-max">점선 ${fmtMillion(g.max)}<br>(백만원)</div>` : '') +
            '</div>';
        const slots = g.slots.map((s) =>
            `<div class="yg-slot${s.now ? ' yg-now' : ''}${g.max > 0 ? ' yg-has-max' : ''}">` +
            barHtml(s.construction, 'construction', '시공') + barHtml(s.settlement, 'settlement', '정산') + '</div>').join('');
        const labels = g.slots.map((s, i) =>
            `<div class="yg-label${s.now ? ' yg-now' : ''}">${i + 1}${s.now ? ' 진행' : ''}</div>`).join('');
        el.innerHTML = `<div class="yg-row yg-plot">${legend}${slots}<div></div></div>` +
            `<div class="yg-row yg-labels"><div></div>${labels}<div></div></div>`;
        el.style.display = '';
    }

    // ═══════════════════════════ 현장 날씨 ═══════════════════════════

    const WEATHER_ICONS = { clear: '☀️', cloudy: '⛅', overcast: '☁️', rain: '🌧️', snow: '❄️', shower: '🌦️' };

    function renderWeather(w) {
        const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        setText('weatherCity', w.city || '안양');
        setText('weatherIcon', WEATHER_ICONS[w.icon] || '⛅');
        setText('weatherTemp', (w.temp != null ? `${w.temp}°` : '--°'));
        setText('weatherCond', w.condition || '-');
        setText('weatherPop', (w.pop != null ? `${w.pop}%` : '--'));
        setText('weatherWind', (w.wind != null ? `${w.wind}m/s` : '--'));
        setText('weatherHumidity', (w.humidity != null ? `${w.humidity}%` : '--'));

        const fc = document.getElementById('weatherForecast');
        if (fc) {
            const days = Array.isArray(w.forecast) ? w.forecast.slice(0, 4) : [];
            fc.innerHTML = days.map((d) => (
                `<div class="wf-day">` +
                `<div class="d">${escapeHtml(d.day || '-')}</div>` +
                `<div class="i">${WEATHER_ICONS[d.icon] || '⛅'}</div>` +
                `<div class="t">${d.high != null ? d.high + '°' : '--'}<small> / ${d.low != null ? d.low + '°' : '--'}</small></div>` +
                `</div>`
            )).join('');
        }

        const alertEl = document.getElementById('weatherAlert');
        if (alertEl) alertEl.textContent = w.alert || '';
    }

    function renderWeatherPlaceholder() {
        const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        setText('weatherTemp', '--°');
        setText('weatherCond', '현장 날씨 API 연동 후 표시됩니다');
        setText('weatherPop', '--');
        setText('weatherWind', '--');
        setText('weatherHumidity', '--');
        const fc = document.getElementById('weatherForecast');
        if (fc) {
            fc.innerHTML = ['', '', '', ''].map(() => (
                `<div class="wf-day"><div class="d">-</div><div class="i">⛅</div><div class="t">--<small> / --</small></div></div>`
            )).join('');
        }
        const alertEl = document.getElementById('weatherAlert');
        if (alertEl) alertEl.textContent = '';
    }

    async function loadWeatherHome() {
        try {
            const res = await fetch(WEATHER_API_BASE);
            if (!res.ok) throw new Error('weather unavailable');
            const data = await res.json();
            renderWeather(data);
        } catch (_e) {
            renderWeatherPlaceholder();
        }
    }

    // ═══════════════════════════ 바로가기 ═══════════════════════════

    function renderShortcutGridHome(rows) {
        const box = document.getElementById('homeFrequentSiteList');
        if (!box) return;

        if (!rows || rows.length === 0) {
            box.innerHTML = '<div class="text-muted small">등록된 바로가기가 없습니다. 관리자 페이지의「홈 화면 바로가기 사이트 관리」에서 추가하면 여기에 표시됩니다.</div>';
            return;
        }

        box.innerHTML = rows.map((row) => {
            const safeUrl = toSafeExternalUrl(row.url || '#');
            const fallbackIcon = escapeHtml(row.icon || '🔗');
            const faviconUrl = buildFaviconUrl(safeUrl);
            const hasFavicon = Boolean(faviconUrl);
            return `
            <a class="mini-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">
                ${hasFavicon
                    ? `<img class="mini-link-favicon" src="${escapeHtml(faviconUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
                    : ''
                }
                <span class="mini-link-icon-fallback${hasFavicon ? ' d-none' : ''}">${fallbackIcon}</span>
                <span>${escapeHtml(row.title || '이름 없음')}</span>
            </a>
        `;
        }).join('');

        box.querySelectorAll('.mini-link').forEach((linkEl) => {
            const imgEl = linkEl.querySelector('.mini-link-favicon');
            const fallbackEl = linkEl.querySelector('.mini-link-icon-fallback');
            if (!imgEl || !fallbackEl) return;
            imgEl.addEventListener('error', () => {
                imgEl.classList.add('d-none');
                fallbackEl.classList.remove('d-none');
            });
            imgEl.addEventListener('load', () => {
                imgEl.classList.remove('d-none');
                fallbackEl.classList.add('d-none');
            });
        });
    }

    async function fetchMeAndPaint() {
        try {
            const res = await fetch('/api/auth/me');
            if (!res.ok) return;
            const me = await res.json();
            const badge = document.getElementById('homeUserBadge');
            if (badge && me.user_id) {
                badge.textContent = me.user_id;
                badge.classList.remove('d-none');
            }
        } catch (_e) {
            // noop
        }
    }

    async function loadFrequentSitesHome() {
        const box = document.getElementById('homeFrequentSiteList');
        try {
            const response = await fetch('/api/schedules/frequent-sites');
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                if (box) {
                    box.innerHTML = '<div class="text-danger small">바로가기 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.</div>';
                }
                return;
            }
            const rows = Array.isArray(data.data) ? data.data : [];
            if (rows.length === 0) {
                renderShortcutGridHome([]);
                return;
            }
            const normalized = rows.slice(0, 12).map((row) => ({
                title: row.title || '이름 없는 사이트',
                url: row.url || '#',
                icon: '🔗',
            }));
            renderShortcutGridHome(normalized);
        } catch (_e) {
            if (box) {
                box.innerHTML = '<div class="text-danger small">바로가기 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.</div>';
            }
        }
    }

    async function initializeHomePage() {
        window.dashboardLoginModal = new bootstrap.Modal(document.getElementById('dashboardLoginModal'));
        bindProgressDetailHandlers();
        // 연간 표는 innerHTML 로 다시 그려지므로 바뀌지 않는 부모에 한 번만 건다(<button> 이라 Enter·Space 도 click 으로 온다)
        const yearBody = document.getElementById('planActualBody');
        if (yearBody) {
            yearBody.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-yt-toggle]');
                if (btn) toggleYearTableKind(btn.dataset.ytToggle);
            });
        }
        const navBtn = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
        navBtn('tpMonthPrev', () => moveMonthView(-1));
        navBtn('tpMonthNext', () => moveMonthView(1));
        navBtn('tpMonthBack', () => { monthViewState.month = ''; renderTotalProgressChartHome(); });
        const ok = await ensureSession();
        if (!ok) return;
        updateNowLabel();
        await fetchMeAndPaint();
        renderTotalProgressChartHome();
        loadTotalProgressHome();
        renderWeatherPlaceholder();
        await Promise.all([loadFrequentSitesHome(), loadWeatherHome()]);
        // 연간 표는 첫 도넛 로드가 해를 알려주면 그때 한 번 불리고(loadTotalProgressHome 끝), 이후 5분마다
        setInterval(loadYearTableHome, YEAR_TABLE_REFRESH_MS);
        setInterval(() => {
            updateNowLabel();
            loadTotalProgressHome();
            loadFrequentSitesHome();
            loadWeatherHome();
        }, 60000);
    }

    window.loadFrequentSitesHome = loadFrequentSitesHome;

    window.addEventListener('load', initializeHomePage);
})();
