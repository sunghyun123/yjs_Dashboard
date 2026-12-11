# app/core/config.py
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    PROJECT_NAME: str = "Schedule API"
    GEMINI_API_KEY: str
    DATABASE_URL: str
    HOST: str = "0.0.0.0"
    PORT: int = 8000
    ALLOWED_ORIGINS: str = "*"
    ALLOWED_HOSTS: str = "*"
    # 카카오 로그인 (REST API 키·리다이렉트 URI는 카카오 개발자 콘솔과 동일해야 함)
    KAKAO_REST_API_KEY: str = ""
    KAKAO_CLIENT_SECRET: str = ""
    KAKAO_REDIRECT_URI: str = ""
    # 카카오맵 JavaScript 키 (프런트 지도 SDK용 — 도메인 제한이 걸린 공개 키)
    KAKAO_MAP_JS_KEY: str = ""
    # 기상청 API허브(apihub.kma.go.kr) 인증키 — 현장 날씨 위젯용
    WEATHER_KMA_AUTH_KEY: str = ""
    # 날씨 조회 격자 좌표(기본: 안양 nx=59, ny=123)
    WEATHER_GRID_NX: int = 59
    WEATHER_GRID_NY: int = 123
    WEATHER_CITY_NAME: str = "안양"
    # 허용 카카오 사용자 목록 JSON 경로 (프로젝트 루트 기준 기본값)
    KAKAO_WHITELIST_PATH: str = "kakao_whitelist.json"
    # HTTPS 리버스 프록시 뒤에서 true (쿠키 Secure)
    COOKIE_SECURE: bool = False
    # 운영 배포 시 true 권장. true면 http 요청을 https로 리다이렉트한다.
    FORCE_HTTPS_REDIRECT: bool = False
    # 사진/문서 업로드 저장 루트
    UPLOADS_DIR: str = "uploads"
    # 세션 만료 기간(일)
    SESSION_TTL_DAYS: int = 30
    # 구글 드라이브 연동
    GDRIVE_SERVICE_ACCOUNT_FILE: str = ""
    GDRIVE_SERVICE_ACCOUNT_JSON: str = ""
    GDRIVE_SHARED_DRIVE_ID: str = ""
    # 외출 복귀 시각(until_time) 비교에 사용. 브라우저는 로컬 날짜+시각으로 저장하므로 서버가 UTC여도 맞춤.
    APP_TIMEZONE: str = "Asia/Seoul"
    # Firebase Firestore 연동 (포트폴리오용 일별 운영지표 분석 파이프라인)
    # 서비스 계정 키 JSON 파일 경로. 비어 있으면 Firestore 동기화 비활성화.
    FIREBASE_CREDENTIALS_FILE: str = ""
    ERP_MONTHLY_KPI_URL: str = "https://erp.yjsboard.com/api/kpi/monthly-performance"
    # 자재 요약: KPI와 같은 호스트·같은 Bearer 키, 경로만 다른 형제 엔드포인트
    ERP_MATERIALS_URL: str = "https://erp.yjsboard.com/api/materials/summary"
    # 공사 목록(자동완성): ERP 수주 테이블이 원본. 비우면 수주대장조회.xlsx 폴백으로 동작한다.
    ERP_CONSTRUCTIONS_URL: str = "https://erp.yjsboard.com/api/constructions/list"
    # 투입일 목록(월간 계획표 '나간 일정' 판정): 같은 호스트·같은 Bearer 키
    ERP_INPUT_DAYS_URL: str = "https://erp.yjsboard.com/api/kpi/input-days"
    ERP_DASHBOARD_API_KEY: str = ""

    # 예전 .env 값이 남아 있어도 기동되게 무시
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    @property
    def cors_origin_list(self) -> list[str]:
        values = [v.strip() for v in self.ALLOWED_ORIGINS.split(",") if v.strip()]
        return values or ["*"]

    @property
    def trusted_host_list(self) -> list[str]:
        values = [v.strip() for v in self.ALLOWED_HOSTS.split(",") if v.strip()]
        return values or ["*"]

    @property
    def firebase_enabled(self) -> bool:
        """서비스 계정 키 파일이 지정되고 실제 존재할 때만 Firestore 동기화 활성화."""
        path = (self.FIREBASE_CREDENTIALS_FILE or "").strip()
        return bool(path) and Path(path).is_file()

    @property
    def sqlite_db_path(self) -> str:
        """
        DATABASE_URL 값을 SQLite 파일 경로로 변환한다.
        - sqlite:///schedule.db -> schedule.db
        - sqlite:////abs/path.db -> /abs/path.db
        그 외 값은 안전하게 기본값 schedule.db로 되돌린다.
        """
        raw = (self.DATABASE_URL or "").strip()
        if raw.startswith("sqlite:////"):
            return raw.replace("sqlite:////", "/", 1)
        if raw.startswith("sqlite:///"):
            return raw.replace("sqlite:///", "", 1) or "schedule.db"
        return "schedule.db"


# settings 객체를 생성해서 다른 파일들에서 import 해서 사용
settings = Settings()
