# 설치하기: Paseo 0.18.1 + Arbiter 패널

이 저장소는 커스텀 Paseo 0.18.1과 **Arbiter** 설정 패널(`committee-plugin`)만 설치합니다.
Committee·Orchestration 스킬은 여기 없으며 [rainxk2/Skills](https://github.com/rainxk2/Skills)에서
설치합니다. 패널은 그 스킬들이 읽는 `~/.committee/config.json`을 편집합니다.

## Windows x64

1. 이 저장소를 받거나 clone합니다. 비공개 저장소이므로 GitHub 접근 권한이 필요하고, 처음에는
   GitHub 로그인 화면이 열릴 수 있습니다.
2. `setup.cmd`를 더블클릭합니다. 스크립트는 다음을 합니다.
   - Node.js 24가 없으면 `winget`으로 설치합니다.
   - 커스텀 Paseo 설치 파일을 내려받아 `installer.sha256`으로 검사한 뒤 설치하고 실행합니다.
   - Arbiter 패널을 빌드해 Paseo에 설치합니다. 플러그인은 격리 없이 실행되므로 Paseo의
     플러그인 스위치를 켜기 전에 묻습니다.
3. Paseo 사이드바에서 **Arbiter**를 열어 역할과 모델을 고릅니다.

스크립트는 스킬을 설치하지 않고 `~/.committee` 아래에 아무것도 쓰지 않습니다. 기존 Paseo
계정과 설정은 그대로 남습니다.

- 앱만 다시 설치: `powershell -NoProfile -ExecutionPolicy Bypass -File .\install-paseo.ps1`
- 패널만 다시 빌드·적용: `node committee-plugin/setup.mjs`
- 상태만 확인: `node committee-plugin/setup.mjs --check`

## 다른 시스템

Paseo 0.18.1을 직접 설치하고 연 다음 `sh setup.sh`로 패널을 설치합니다.

## 이 빌드의 업데이트 설정

Paseo의 **Desktop 업데이트** 설정 기본값은 **확인 안 함(Never)** 입니다. 수동 업데이트 버튼은
그대로 쓸 수 있지만, 공식 업데이트를 설치하면 커스텀 빌드가 교체되므로 `setup.cmd`를 다시
실행하세요.
