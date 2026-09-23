# 처음 설치하기: Committee · Orchestration · Arbiter Loop

이 문서는 Windows PowerShell 7 기준입니다. 처음 설치하면 **코드 설치 → Paseo 플러그인 설치 →
내 계정에 맞는 역할 설정 → 확인** 순서로 진행하세요. 기존 설치를 업데이트하는 방법은 맨 아래에
있습니다. 명령은 별도 표시가 없으면 이 저장소의 루트에서 실행합니다.

## 1. 준비물 확인

Node.js 24, Paseo, 사용할 에이전트 CLI를 설치하고 로그인합니다. Codex 로그인 방법은
[OpenAI 인증 문서](https://learn.chatgpt.com/docs/auth)를 따르세요. 설치 상태를 확인합니다.

```powershell
node --version
paseo --version
paseo provider ls
```

Paseo 데몬이 꺼져 있으면 `paseo start`를 실행한 뒤 `paseo provider ls`를 다시 실행하세요.
사용할 제공자의 상태가 `available`이어야 합니다. 모델과 추론 단계는 다음처럼 확인합니다.

```powershell
paseo provider models codex --thinking
paseo provider models claude --thinking
```

Committee는 같은 제공자에서 두 좌석을 실행할 수 있지만, 서로 다른 제공자를 쓰면 두 의견이
더 독립적입니다. Orchestration의 Cross-review에는 **다른 제공자 계열**이 필요합니다.
Codex의 두 로그인은 계정이 달라도 같은 계열이므로 Codex와 Claude처럼 서로 다른 계열을
준비하세요.

## 2. 저장소를 받고 코드 검사하기

아래 주소를 실제 GitHub 저장소 주소로 바꿔 실행합니다.

```powershell
git clone https://github.com/OWNER/Arbiter.git Arbiter
cd Arbiter
npm ci --prefix committee-plugin
npm run typecheck --prefix committee-plugin
node machinery/committee/tests/run-all.mjs
```

모든 테스트가 `PASS`여야 합니다. Runner는 Node.js 스크립트라 별도 빌드가 없습니다.
플러그인은 `npm ci`로 의존성을 설치하고 `typecheck`로 검사합니다. Paseo가 플러그인을
설치할 때 실제 실행 코드를 로드합니다.

## 3. Runner 설치하기

먼저 변경 예정 파일을 확인하고, 이어서 설치합니다.

```powershell
node machinery/install.mjs --check --modules loop --no-configs
node machinery/install.mjs --modules loop --no-configs
```

`loop`는 Committee와 Orchestration까지 함께 설치합니다. 하나만 필요하면 `loop` 대신
`committee` 또는 `orchestration`을 쓰세요. `--no-configs`는 다른 사람의 좌석·역할 설정을
복사하지 않습니다. 다음 단계에서 **내 계정**으로 설정합니다.

## 4. Paseo 설정 화면 설치하기

Paseo의 **Settings → Plugins**에서 플러그인을 켠 다음, 저장소 루트에서 실행합니다.

```powershell
paseo plugin install (Join-Path (Get-Location).Path "committee-plugin")
paseo plugin ls
```

`committee-plugin`의 상태가 `running`이면 완료입니다. 이미 설치한 사람은 `install` 대신
`paseo plugin reload committee-plugin`을 사용하세요. Paseo 사이드바에 **Committee**가
나타나며, 안에 `Chains`, `Committee`, `Orchestration`, `Start` 탭이 있습니다.

## 5. 선택 사항: API 키용 Codex 프로필 만들기

ChatGPT 로그인만 사용할 사람은 이 단계를 건너뛰세요. API 키 로그인을 별도로 쓰려면 기본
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
        "models": [{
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
        }]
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
모델 목록을 새로 읽습니다.

## 6. Committee와 Orchestration 카드 채우기

Paseo 사이드바의 **Committee**를 열고 상단의 **Committee** 탭을 누르세요. `Seat C1`,
`Seat C2`, `Arbiter` 카드가 있습니다. 각 카드에서 다음 순서로 설정합니다.

1. `Provider`를 먼저 고릅니다. 다른 제공자로 바꾸면 모델·추론 단계·권한 모드도 그 제공자의
   기본값으로 바뀝니다.
2. `Model`을 확인합니다. `Codex (API)`를 골랐다면 앞 단계에서 허용한 Luna만 보여야 합니다.
3. `Reasoning`과 `Permission mode`를 고릅니다. Codex 역할에는 `full-access`, Claude 역할에는
   `bypassPermissions`처럼 작업에 필요한 쓰기와 비대화형 실행이 가능한 모드를 선택하세요.
4. 처음에는 `Fast off`로 두고 `Save`를 누릅니다. 카드에 모델명이 보이고 `Applied`, `Ready`
   표시가 모두 뜨는지 확인합니다. 값이 `not offered by this provider`로 보이면 모델을
   다시 선택해 저장하세요.

필요하면 `Round cap`을 조정하세요. 기본값 3은 **한 번의 Committee 판단 안에서** 가능한
최대 라운드 수입니다.

이제 **Orchestration** 탭에서 `Finder`, `Implementer`, `Reviewer`, `Cross-review`,
`Orchestrator`를 같은 방식으로 저장하세요. `Implementer`는 코드에 쓸 수 있어야 합니다.
`Cross-review`는 `Reviewer`와 다른 제공자 계열을 선택하세요. 두 Codex 로그인은 다른
계열로 취급되지 않습니다.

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
아카이브하세요. 전체 흐름을 시작할 때는 플러그인의 **Start** 탭에서 문제 설명(20자 이상),
Git 저장소 경로, 프로젝트 이름, `Judgement cap`을 입력하고 `Start chain`을 누릅니다.
`Judgement cap`은 판단을 새로 여는 횟수로, 위의 `Round cap`과 다릅니다. 진행 상황은
**Chains** 탭에서 봅니다. 전체 흐름은 수십 분 걸릴 수 있으니 첫 확인에 쓰지는 마세요.

## 업데이트할 때

이미 설치했다면 저장된 역할 설정은 유지한 채 코드를 갱신합니다. 이전에 선택한 모듈이
`loop`가 아니었다면 아래 명령에서도 같은 모듈을 쓰세요.

```powershell
git pull --ff-only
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

| 증상 | 확인할 것 |
| --- | --- |
| 플러그인이 안 보이거나 `failed` | `paseo plugin ls`, `paseo plugin logs committee-plugin` |
| 제공자가 `Not Ready` | `paseo provider diagnostic <provider-id>`, 해당 CLI 로그인 상태 |
| API 프로필에 모델이 너무 많이 보임 | `models`를 썼는지 확인(`additionalModels` 아님), `paseo reload --json` 실행, 설정 탭 다시 열기 |
| 모델에 `not offered by this provider` 표시 | 그 카드의 Provider와 Model을 다시 선택하고 `Save` |
| Cross-review 시작이 거부됨 | Reviewer와 다른 제공자 계열 선택 |

API 키나 `auth.json`을 저장소에 넣지 마세요. 이 저장소의 설치 스크립트는 개인 설정을
GitHub로 복사하지 않습니다.
