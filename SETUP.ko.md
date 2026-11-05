# 처음 설치하기: Committee · Orchestration · Arbiter Loop

처음에는 저장소를 받은 뒤 Windows x64에서 `setup.cmd`를 더블클릭하세요. 저장소의 Paseo
0.12.0 설치 파일을 내려받아 SHA-256을 검사한 뒤, 기존 앱을 종료하고 새 앱을 설치·실행합니다.
이 빌드는 **자동 업데이트 확인과 종료 시 자동 설치만 끕니다.** 설정의 수동 업데이트 버튼은
그대로 사용할 수 있습니다. 그 버튼으로 공식 업데이트를 설치하면 커스텀 빌드가 교체되므로
`setup.cmd`를 다시 실행하세요. 이어서 **의존성 갱신 → 검사 → Runner 설치 → 계정·역할
선택 → 플러그인 설치**가 진행됩니다. 저장소가 비공개이므로 GitHub 접근 권한이 필요하고,
처음에는 GitHub 로그인 화면이 열릴 수 있습니다. macOS는 `sh setup.sh`가 커스텀 Paseo까지 설치합니다. Windows ARM64와 Linux는 Paseo를 별도로 설치하고
`sh setup.sh`를 실행합니다. Windows에서는 Node.js가 없거나 24보다
오래됐을 때 `winget`으로 설치·갱신도 시도합니다. macOS는 Homebrew가 있으면 같은
작업을 시도합니다. 기존 설치를 업데이트하는 방법은 맨 아래에 있습니다.
명령은 별도 표시가 없으면 이 저장소의 루트에서 실행합니다.

## 1. 처음 실행 전 사람이 할 일

1. Windows x64에서는 Paseo를 미리 설치할 필요가 없습니다. `setup.cmd`가 저장소의
   커스텀 0.12.0 설치 파일을 받고 설치·실행합니다. macOS도 `setup.sh`가 같은 일을 합니다.
   Linux에서는 Paseo 0.12.0을 먼저 설치하고 열어 두세요. Desktop이 자체 데몬을 실행합니다. 오래된 버전에서
   Runner만 설치하려면 `node machinery/setup.mjs --skip-plugin`을 사용하세요.
2. 사용할 제공자 계정에 로그인하세요. 두 Codex 계정을 쓸 경우 스크립트가 Codex CLI가
   없으면 npm으로 설치하고, 기본 ChatGPT 브라우저 로그인과 별도 API 키 로그인을
   안내합니다. **API 키 생성·입력은 본인이 해야 합니다.** Claude 등 다른 제공자는
   해당 CLI를 설치하고 로그인해야 합니다. Cross-review도 Codex로 실행할 수 있으므로
   Claude 설치는 선택 사항입니다. Paseo의 [제공자 안내](https://paseo.sh/docs/supported-providers)에
   설치 경로가 있습니다.
3. Windows에서 `winget`을 사용할 수 없거나 macOS에 Homebrew가 없거나 Linux에서
   Node.js 24 이상이 없다면 [Node.js](https://nodejs.org/en/download)를 설치하세요.
   Windows의 GitHub CLI도 `winget`이 없으면 [직접 설치](https://cli.github.com/)해야 합니다.
   이 경우에만 도구를 수동으로 설치한 뒤 스크립트를 다시 실행하면 됩니다.

준비 상태를 직접 보고 싶을 때만 다음 명령을 실행하세요.

```powershell
node --version
paseo --version
paseo provider ls
```

Paseo 데몬이 꺼져 있다면 설치 스크립트가 시작을 시도합니다. 사용할 제공자의 상태가
`available`이어야 합니다. 모델과 추론 단계를 직접 확인하려면 다음 명령을 씁니다.

```powershell
paseo provider models codex --thinking
paseo provider models claude --thinking
```

Committee는 같은 제공자에서 두 좌석을 실행할 수 있지만, 서로 다른 제공자를 쓰면 두 의견이
더 독립적입니다. Orchestration의 Cross-review는 **새 Reviewer 세션**에서 같은 작업을
다시 검토합니다. 같은 제공자·모델을 써도 되지만, 다른 제공자를 쓰면 판단의 다양성이
커질 수 있습니다. 두 Reviewer는 서로의 리뷰를 읽지 않도록 지시받습니다.

## 2. 저장소를 받고 한 번에 설정하기

저장소가 비공개라면 소유자의 GitHub 초대를 받은 계정으로 접속하세요. Git이 있으면
아래 명령으로 받을 수 있고, Git이 없다면 GitHub의 **Code → Download ZIP**으로 받아
압축을 풀어도 됩니다. 그 폴더에서 Windows는 `setup.cmd`를 더블클릭하면 됩니다.
macOS/Linux는 터미널에서 `sh setup.sh`를 실행하세요. 설치 계획을 미리 보고 싶다면
`node machinery/setup.mjs --check`를 선택적으로 실행합니다.

```powershell
git clone https://github.com/rainxk2/Paseo-Arbiter.git
cd Paseo-Arbiter
.\setup.cmd
```

실행하면 먼저 **한국어 / English**를 선택합니다. 호환 범위 안에서 npm
의존성을 갱신하고 감사·타입 검사·전체 테스트를 통과한 뒤 Runner를 설치합니다. 갱신한
의존성에서 검사가 실패하면 검증된 잠금 파일 버전으로 돌아갑니다. 버전을 고정하고 싶다면
`--frozen-deps`를 붙이세요.

Codex 계정이 두 개인지 묻는 질문에 `y`를 입력하면 기본 Codex 홈의 ChatGPT 로그인을
확인하고, 별도의 API 키 홈과 `Codex (API)` 제공자를 만듭니다. **API 키는 입력 중 표시되지
않으며 Git 저장소에 기록되지 않습니다.** 설치기는 해당 키로 GPT-5.6 Luna와 GPT-6
Luna에 짧은 API 요청을 보내고, **실제로 성공한 모델만** `Codex (API)` 목록에 넣습니다.
테스트 요청에는 소액의 API 비용이 발생하며 응답을 저장하지 않습니다. 다른 모델도
사용한다면 추가 모델 ID를 입력해 같은 방식으로 확인할 수 있습니다. 친구의 키에서
한 모델만 성공하면 그 모델만 표시됩니다.
나중에 계정 권한이 바뀌면 `node machinery/setup.mjs --configure-only --reconfigure`로
다시 확인하세요.

Paseo에서 새로 만드는 구독 Codex 대화를 Codex 앱 작업 기록과 분리하려면 첫 설치 때
`.\setup.cmd --isolate-codex-history`를 실행하세요. 이미 설치했다면 저장된 모델·역할을
다시 고르지 않고 `node machinery/setup.mjs --configure-only --isolate-codex-history`만
실행하면 됩니다. 스크립트가 `~/.codex-paseo-sub` 전용 홈을 만들고 같은 ChatGPT 구독 계정의
로그인을 한 번 요청합니다. 인증 파일을 복사하지 않습니다. API 프로필의 SQLite 상태 경로는
기존 API 홈으로 고정하되, 키·허용 모델·역할 선택은 유지합니다.
기존 Codex 앱 기록은 남으며, 목록에서 숨기려면 해당 작업을 보관 처리하세요.
[Codex 상태 경로](https://learn.chatgpt.com/docs/config-file/environment-variables)와
[Paseo 제공자 환경 변수](https://paseo.sh/docs/custom-providers) 문서에 근거한 설정입니다.
기본 `~/.codex`가 이미 API 키로 로그인돼 있다면 스크립트는 그 자격 증명을 덮어쓰지 않고
중단합니다. [OpenAI 인증 문서](https://learn.chatgpt.com/docs/auth)에 따라 기본 홈을
ChatGPT 로그인으로 정리한 뒤 다시 실행하세요.
이후 주 제공자와 독립 검토 제공자, 모델·추론 단계·권한 모드를 번호로 고릅니다. 저장 전
요약을 확인하세요. 기존 역할 설정은 건드리지 않으며, 다시 선택하려면
`node machinery/setup.mjs --reconfigure`를 사용합니다. 변경 전 설정은 백업됩니다.
플러그인 스위치가 꺼져 있으면 접근 범위를 설명하고 켜도 되는지 묻습니다.

자동 설치를 마친 사람은 아래 수동 설치 단계(3·4·5단계)를 건너뛰고 6·7단계에서 결과를
확인하세요. API 프로필을 나중에 추가했다면 `--configure-only --reconfigure`로 역할만
다시 고를 수 있습니다.

직접 명령을 하나씩 실행하고 싶다면 다음 명령으로 코드를 검사합니다.

```powershell
npm ci --prefix committee-plugin
npm run typecheck --prefix committee-plugin
node machinery/committee/tests/run-all.mjs
```

모든 테스트가 `PASS`여야 합니다. Runner는 Node.js 스크립트라 별도 빌드가 없습니다.
플러그인은 `npm ci`로 의존성을 설치하고 `typecheck`로 검사합니다. Paseo가 플러그인을
설치할 때 실제 실행 코드를 로드합니다.

## 3. Runner 수동 설치하기

먼저 변경 예정 파일을 확인하고, 이어서 설치합니다.

```powershell
node machinery/install.mjs --check --modules loop --no-configs
node machinery/install.mjs --modules loop --no-configs
```

`loop`는 Committee와 Orchestration까지 함께 설치합니다. 하나만 필요하면 `loop` 대신
`committee` 또는 `orchestration`을 쓰세요. `--no-configs`는 다른 사람의 좌석·역할 설정을
복사하지 않습니다. 다음 단계에서 **내 계정**으로 설정합니다.

## 4. Paseo 설정 화면 수동 설치하기

Paseo의 **Settings → Plugins**에서 플러그인을 켠 다음, 저장소 루트에서 실행합니다.

```powershell
paseo plugin install (Join-Path (Get-Location).Path "committee-plugin")
paseo plugin ls
```

`committee-plugin`의 상태가 `running`이면 완료입니다. 이미 설치한 사람은 `install` 대신
`paseo plugin reload committee-plugin`을 사용하세요. Paseo 사이드바에 **Committee**가
나타나며, 안에 `Chains`, `Committee`, `Orchestration`, `Start` 탭이 있습니다.

## 5. 선택 사항: API 키용 Codex 프로필 수동 설정

자동 스크립트에서 두 Codex 계정을 설정했다면 이 단계를 건너뛰세요. 직접 설정하려면 기본
Codex 로그인과 다른 `CODEX_HOME`을 사용합니다. 아래 예시는 `codex-api`라는 Paseo 제공자
ID를 만듭니다. **GPT-5.6 Luna만 허용된 계정**의 예시이며, 친구마다 실제 사용 가능한 모델은
다를 수 있습니다.

먼저 별도 Codex 홈을 만들고 그 홈에 API 키로 로그인합니다. 키는 저장소나 명령 기록에
적지 마세요. PowerShell 7에서는 다음처럼 입력을 가릴 수 있습니다.

```powershell
$apiCodexHome = Join-Path $env:USERPROFILE ".codex-api"
New-Item -ItemType Directory -Force -Path $apiCodexHome | Out-Null
$env:CODEX_HOME = $apiCodexHome
Read-Host "OpenAI API key" -MaskInput | codex login --with-api-key
codex login status
Remove-Item Env:CODEX_HOME
```

`codex login status`가 API 키 로그인을 표시해야 합니다. 이제 `~/.paseo/config.json`의
**기존** `agents.providers` 객체에 아래 `codex-api` 항목만 추가하세요. 파일 전체를 이
예시로 덮어쓰면 기존 Paseo 설정이 사라집니다. `CODEX_HOME`은 위에서 만든 디렉터리의
실제 절대 경로로 바꾸세요. Windows 경로도 JSON에서는 `/`를 쓰면 간단합니다.

```json
{
  "agents": {
    "providers": {
      "codex-api": {
        "extends": "codex",
        "label": "Codex (API)",
        "env": { "CODEX_HOME": "C:/Users/YOUR_NAME/.codex-api" },
        "models": [
          {
            "id": "gpt-5.6-luna",
            "label": "GPT-5.6-Luna",
            "isDefault": true,
            "thinkingOptions": [
              { "id": "low", "label": "Low" },
              { "id": "medium", "label": "Medium" },
              { "id": "high", "label": "High", "isDefault": true },
              { "id": "xhigh", "label": "Extra High" },
              { "id": "max", "label": "Maximum" }
            ]
          }
        ]
      }
    }
  }
}
```

`models`는 기본 Codex의 모델 목록을 **대체**합니다. `additionalModels`는 목록에 더하는
설정이라 이 경우에는 쓰지 않습니다. 저장한 뒤 적용 결과를 확인합니다.

```powershell
paseo reload --json
paseo provider models codex-api --thinking
```

첫 명령 결과의 `appliedPaths`에 `agents.providers`가 있고, 두 번째 명령 결과에
`gpt-5.6-luna` **한 줄만** 있어야 합니다. [Paseo 제공자 설정 문서](https://paseo.sh/docs/custom-providers)에서
프로필별 모델 목록 형식을 확인할 수 있습니다. 설정 변경 후 Committee 탭을 다시 열면
모델 목록을 새로 읽습니다. 자동 설치를 이미 진행했다면
`node machinery/setup.mjs --configure-only --reconfigure`로 이 API 프로필을 역할에 배정하세요.

## 6. 자동 설정 결과 확인하기

자동 스크립트를 완료했다면 역할 카드를 다시 입력할 필요는 없습니다. Paseo 사이드바의
**Committee**를 열어 `Seat C1`, `Seat C2`, `Arbiter` 카드에 선택한 제공자·모델이
표시되고 `Applied`, `Ready`가 뜨는지 확인하세요. **Orchestration** 탭에서도
`Finder`, `Implementer`, `Reviewer`, `Cross-review`, `Orchestrator`가 같은 상태인지
확인합니다. `Codex (API)` 카드의 모델 선택지에는 설치할 때 지정한 허용 모델만
보여야 합니다.

**Optional skills**에서 Committee는 `Grill-me`와 `i-have-adhd`, Orchestration은
`Ponytail`과 `i-have-adhd`, **Start**는 세 가지를 켜고 `Save`할 수 있습니다.
**Start** 탭의 스위치는
Arbiter Loop용입니다. 기본값은 모두 꺼짐이고, 설정은 이 컴퓨터의
`~/.committee/loop.json`에 저장됩니다. Committee 설치에는 `Grill-me`와 그 의존 스킬
`grilling`이 포함되며, 모든 모듈에는 `i-have-adhd`와 Ponytail 스킬 6개(`ponytail`,
`ponytail-review`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain`, `ponytail-help`)가
설치됩니다. 출처와 고정된 버전은
`skills-lock.json`, 라이선스는 각 스킬 폴더의 `LICENSE`에 있습니다.

Grill-me는 **처음 Committee 판단을 맡은 Arbiter**만 실행합니다. Committee 단독 실행에서는
첫 판단 D1 전에 문답을 마칩니다. Loop를 **Start** 탭에서 시작해 첫 단계가 Committee이고
Committee나 Start의 Grill-me 스위치가 켜져 있다면 별도 Paseo Arbiter 에이전트가 열려
그곳에서 시작 문답을 마칩니다. 계획(`--from-plan`)에서 시작해 처음에 Committee가 없는
Loop는 문답을 건너뜁니다. Orchestrator는 Grill-me를 실행하지 않습니다.
그 에이전트에서 질문에 답하고 합의가 끝났다고 확인하면 첫 Committee 판단을 마치고
무인 Loop로 넘깁니다. 이후 Committee 재개나 Orchestration 단계는 더 이상 질문하지
않고 필요한 가정을 기록하며 진행합니다. `i-have-adhd`는 사용자와 직접 대화하는
Committee Arbiter와 Orchestration Orchestrator에게만 적용됩니다. `Ponytail`은
Orchestration Implementer의 코드 선택에만 적용되며, Loop 안의 Implementer도 포함합니다.
대화 스타일에는 적용되지 않습니다.
Committee C1/C2와 Orchestration Finder·Reviewer에게는 두 스킬을 전달하지 않습니다.
Driver를 CLI에서 Committee 판단으로 직접 시작할 때 Grill-me가 켜져 있다면 먼저 대화에서 문답을
끝내고 `--preflight-complete`를 전달하세요. 문답이 끝나지 않은 무인 실행은
`grill_me_preflight_required`로 거부됩니다.

Ponytail 스위치는 기본 `ponytail`을 Implementer에게만 적용합니다. 사용자에게 직접 응답하는
Committee Arbiter나 Orchestration Orchestrator에게 `ponytail-review`(변경분),
`ponytail-audit`(저장소 전체), `ponytail-debt`(`ponytail:` 주석 목록),
`ponytail-gain`(공개 벤치마크 카드)을 이름으로 직접 요청할 수 있습니다.
`ponytail-help`는 목록 안내용입니다. 이 단발성 스킬을 요청해도 기본 Ponytail이 자동으로
켜지지 않습니다. 별도 `ponytail-refactor` 스킬은 없고, 리팩터링은 기본 Ponytail의 적용
사례입니다. 설치 스크립트는 스킬 파일만 설치하고 공식 플러그인의 훅은 설치하지 않습니다.
포함된 `ponytail-help` 안내는 이 방식에 맞게 조정했고, 원본과 조정본 해시를
`skills-lock.json`에 기록했습니다. 모든 세션에 자동 적용하는 훅과 자동 업데이트는 없습니다.

자동 설정을 건너뛰었거나 카드를 바꾸고 싶을 때만 다음 순서로 직접 설정하세요.

1. `Provider`를 먼저 고릅니다. 다른 제공자로 바꾸면 모델·추론 단계는 그 제공자의
   기본값으로, 권한 모드는 Codex `full-access` 또는 Claude `bypassPermissions`로 바뀝니다.
   이미 저장된 카드의 권한 모드는 직접 바꾸기 전까지 유지됩니다.
2. `Model`, `Reasoning`, `Permission mode`를 고릅니다. Codex 역할에는
   `full-access`, Claude 역할에는 `bypassPermissions`처럼 쓰기와 비대화형 실행이
   가능한 모드를 선택합니다. `Implementer`는 코드에 쓸 수 있어야 합니다.
3. 처음에는 `Fast off`로 두고 `Save`를 누릅니다. `not offered by this provider`가
   보이면 그 카드의 모델을 다시 고르세요. `Cross-review`는 `Reviewer`와 같은
   제공자·모델도 선택할 수 있으며, 별도의 새 세션으로 실행됩니다.

필요하면 `Round cap`을 조정하세요. 기본값 3은 **한 번의 Committee 판단 안에서** 가능한
최대 라운드 수입니다.

이 카드들은 내 컴퓨터의 `~/.committee/seats.json`, `roles.json`, `loop.json`에 저장됩니다.
다른 사람의 설정 파일을 GitHub에 올리거나 그대로 복사하지 않아도 됩니다.

## 7. 마지막 확인과 첫 실행

`paseo plugin ls`가 `running`이고, 사용할 제공자가 `paseo provider ls`에서
`available`인지 다시 확인하세요. API 프로필을 만들었다면 `paseo provider models codex-api
--thinking`의 결과가 실제 허용 모델과 일치해야 합니다. 모델 목록은 계정 권한을 증명하지
않으므로, 비용이 발생해도 괜찮다면 짧은 요청으로 한 번 시험해 볼 수 있습니다.

```powershell
paseo run --provider codex-api/gpt-5.6-luna --thinking high --mode full-access --cwd (Get-Location).Path --wait-timeout 2m "Reply with exactly OK. Do not use tools."
```

`OK`가 나오면 API 프로필의 실제 실행도 확인된 것입니다. 테스트 작업은 Paseo에서
아카이브하세요. 스크립트가 기존 API 프로필을 재사용했다면 예시의 `codex-api` 대신 화면에
표시된 제공자 ID를 쓰세요. 전체 흐름을 시작할 때는 플러그인의 **Start** 탭에서 문제 설명(20자 이상),
Git 저장소 경로, 프로젝트 이름, `Judgement cap`을 입력하고 `Start chain`을 누릅니다.
Grill-me가 켜져 있으면 버튼이 `Start with Grill-me`로 바뀌며, 새로 생긴 Paseo
에이전트를 열어 시작 질문에 답해야 합니다.
`Judgement cap`은 판단을 새로 여는 횟수로, 위의 `Round cap`과 다릅니다. 진행 상황은
**Chains** 탭에서 봅니다. 전체 흐름은 수십 분 걸릴 수 있으니 첫 확인에 쓰지는 마세요.

## 다른 컴퓨터의 Remote Control

이 저장소에는 Paseo 페어링 키나 연결된 호스트 목록이 포함되지 않습니다. 설치 스크립트도
다른 컴퓨터의 `~/.paseo`를 복사하지 않습니다. 따라서 새 컴퓨터에 저장소만 받아 설치하면
그 컴퓨터의 Paseo 데몬을 사용합니다. Remote Control에서 휴대폰 등을 연결하려면 **그
컴퓨터**의 Paseo에서 직접 페어링해야 합니다. 다른 사람에게 내 페어링 링크를 보내거나
`~/.paseo` 디렉터리를 복사하지 마세요. 어느 호스트를 보고 있는지 확신이 없으면
Paseo **Settings → 해당 호스트 → Overview → Full status**에서 호스트 이름과 서버 ID를
확인하세요. `PASEO_HOST`를 다른 컴퓨터 주소로 직접 설정한 경우에는 그 설정도
제거해야 로컬 호스트를 대상으로 합니다. [Paseo 연결 안내](https://paseo.sh/docs/connectivity)

## 업데이트할 때

이미 설치했다면 저장된 역할 설정은 유지한 채 코드를 갱신합니다. 가장 짧은 방법은
다음 두 명령입니다.

```powershell
git pull --ff-only
node machinery/setup.mjs
```

스크립트는 검사와 Runner 복사, 플러그인 재로드를 수행하고 기존 역할 설정을 유지합니다.
이전에 선택한 모듈이 `loop`가 아니었다면 `--modules committee` 또는
`--modules orchestration`을 다시 붙이세요. 직접 단계를 나눠 진행하려면 아래 순서입니다.

```powershell
npm ci --prefix committee-plugin
npm run typecheck --prefix committee-plugin
node machinery/committee/tests/run-all.mjs
node machinery/install.mjs --check --modules loop --no-configs
node machinery/install.mjs --modules loop --no-configs
paseo plugin reload committee-plugin
paseo plugin ls
```

`--no-configs` 덕분에 기존 `~/.committee` 설정은 덮어쓰지 않습니다. Paseo의 제공자 설정을
바꾼 경우에는 별도로 `paseo reload --json`을 실행하세요.

## 막혔을 때

| 증상                                       | 확인할 것                                                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| 플러그인이 안 보이거나 `failed`            | `paseo plugin ls`, `paseo plugin logs committee-plugin`                                        |
| 제공자가 `Not Ready`                       | `paseo provider diagnostic <provider-id>`, 해당 CLI 로그인 상태                                |
| API 프로필에 모델이 너무 많이 보임         | `models`를 썼는지 확인(`additionalModels` 아님), `paseo reload --json` 실행, 설정 탭 다시 열기 |
| 모델에 `not offered by this provider` 표시 | 그 카드의 Provider와 Model을 다시 선택하고 `Save`                                              |
| Cross-review 시작이 거부됨                 | Cross-review 카드의 제공자·모델·권한 모드와 해당 계정의 사용 가능 상태 확인                    |

API 키나 `auth.json`을 저장소에 넣지 마세요. 이 저장소의 설치 스크립트는 개인 설정을
GitHub로 복사하지 않습니다.
