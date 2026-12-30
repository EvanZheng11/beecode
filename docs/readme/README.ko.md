# BeeCode

Codeg는 Claude Code, Codex, Pi, OpenCode, ZCode를 각자의 프로그램으로 직접 실행하고 나머지 에이전트와는 [Agent Client Protocol](https://agentclientprotocol.com)로 통신하므로, 에이전트마다 같은 구조화된 인터페이스를 갖습니다. 스물한 개가 기본 내장되어 있으며, 그중 대부분은 Codeg가 대신 설치하고, 버전을 고정하고, 업데이트합니다.

[MiniMax Code](../agents/minimax-code.md), [ZCode](../agents/zcode.md) 스킬 패키지 관리와 스킬 일괄 가져오기도 지원합니다.

[BeeCode 다운로드](https://github.com/EvanZheng11/beecode/releases/latest) · [서버 설치](https://github.com/EvanZheng11/beecode/blob/main/install.sh)

**Codeg 모바일 클라이언트** — [iOS 앱](https://apps.apple.com/app/codeg-client/id6785199071) 또는 [Android APK](https://github.com/spacering-net/codeg/releases?q=mobile-v2&expanded=true)를 설치한 뒤 데스크톱 앱의 **웹 서비스**나 직접 운영하는 `codeg-server`를 가리키게 하세요: 주소와 토큰만 넣으면 끝입니다. 연결 절차는 [모바일 앱](https://docs.codeg.app/getting-started/installation#mobile-apps) 참고.

BeeCode는 Claude Code, Codex CLI, OpenCode, Gemini CLI, Pi 등을 한 작업 공간에서 사용하는 다중 에이전트 코딩 도구입니다.

기존 대화를 가져와 검색하고 이어서 작업할 수 있습니다. 도구 호출과 코드 변경을 확인하고, 작업 보드와 독립된 Git worktree로 업무를 나눌 수 있습니다. 편집기, 터미널, 브라우저, 캔버스를 제공하며 모델, MCP 서비스, 스킬도 관리합니다.

[개인 어시스턴트](https://docs.codeg.app/guide/assistants): 자신만의 페르소나와 기억을 가진 어시스턴트. 전용 페이지에서 대화하거나 어느 대화에서든 `@`로 부를 수 있고, 일을 나눠 맡겨 PR까지 챙깁니다.

[확장](https://docs.codeg.app/guide/extensions): BeeCode에 패널, 명령, 테마, 훅을 추가하거나 에이전트에 새 도구를 제공합니다. 확장 센터, npm, GitHub에서 설치할 수 있습니다.

macOS, Windows, Linux 데스크톱 앱과 독립 서버, Docker 배포를 지원합니다. 프로젝트를 열고 에이전트의 계정이나 API 키를 설정한 뒤 대화를 시작하세요. 시스템 권한이 필요한 기능은 실행 환경에 따라 다릅니다.

원본 프로젝트의 개발자와 기여자, 사용된 오픈 소스의 관리자에게 감사드립니다.

이 프로젝트의 원본: https://github.com/spacering-net/codeg
