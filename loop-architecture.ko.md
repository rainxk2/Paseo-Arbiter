# 전체 루프 — Committee, Orchestration, 그리고 두 계층의 연결

문제가 판단이 되고, 판단이 코드가 되며, 코드를 만들 수 없는 상황이 새 판단으로 돌아가는
과정을 설명한다. Committee를 Paseo로 옮기고 실제 두 라운드 판단으로 검증한 뒤
2026-08-22에 작성했다.

## 전체 모양

```text
                                문제
                                 │
              ┌──────────────────▼──────────────────┐
              │            COMMITTEE                │
              │  D1 → R1(블라인드) → R2 → R3 … Rcap │
              │  위원 둘, Arbiter 한 명             │
              └──────────────────┬──────────────────┘
                                 │ terminal 파일 하나
         ┌───────────────────────┼───────────────────────┐
         │                       │                       │
   verdict.md              verdict-handoff.md        error.md
   converged               needs-evidence            중단
   no-real-disagreement          │                       │
   conditional                   │                       ▼
         │                       │                     사람
         │              ┌────────▼────────┐
         │              │ 확인 작업 실행  │  ← Committee 내부에 남음
         │              └────────┬────────┘
         │                       │ jNNN-check-result.md = 새 근거
         │                       └──────────► 새 판단
         ▼
┌────────────────────────────────────────────┐
│           ORCHESTRATION                    │
│  Orchestrator   — 파일 내용 수정 금지       │
│    ├─ Finder ──────────┐                   │
│    │      ▲            ▼                   │
│    │      └──── Implementer                │
│    │                   │                   │
│    │              Reviewer                 │
│    │                   │                   │
│    ├── 교차 검증 ◄─────┘                   │
│    └── 병합(Orchestrator)                  │
└────────────────────┬───────────────────────┘
                     │ terminal 파일 하나
     ┌───────────────┼───────────────┬───────────────┐
     │               │               │               │
 shipped        escalated     failed-procedural   stopped
 (병합됨)            │               │               │
     │               │               ▼               ▼
     ▼               │              사람            사람
    완료             │
                     │  처음 나온 질문 ──► 새 판단
                     └─ 이미 물은 질문 ──► Orchestrator가 결정하고 계속
```

그림 어디에도 사람의 응답을 기다리는 화살표는 없다. `failed-procedural`과 `stopped`가
사람에게 가는 이유는 실행 장치가 고장 났거나 사람이 개입하기로 했기 때문이다. 루프가
승인을 기다리며 멈춘다는 뜻이 아니다.

## 각 계층의 책임

| | Committee | Orchestration |
| --- | --- | --- |
| 답할 질문 | *무엇이 옳은가?* | *구현됐고 검증을 통과했는가?* |
| 코드 작성 | 하지 않음 | Worktree의 Implementer만 작성 |
| 독립성 | **핵심 목적**: 위원·좌석 블라인드 | 필요 없음. 여기서는 신원이 유용함 |
| 반복 단위 | 기본 3라운드, 3~10으로 설정 가능. Arbiter 바깥에서 강제 | 라운드가 아닌 작업 |
| terminal 파일 | verdict / verdict-handoff / error | outcome.md |
| 상위 판단 요청 | 없음. 최상위 계층 | Committee |

구분 기준은 "계획 대 실행"이 아니라 **결정 대 사실**이다. Committee 라운드는
독립적이고 근거 있는 결정을 얻기 때문에 비싸다. Orchestration 작업은 이미 내려진
결정을 실행하기 때문에 상대적으로 싸다. Orchestration이 *무엇을 만들지* 판단하게
되는 순간 역할에서 벗어난다. 이를 잡기 위해 상향 요청 경로가 있다.

## 세 가지 인계

인계는 항상 **메시지가 아닌 파일**로 한다. 취향의 문제가 아니다. 예전 전송 수단에서는
메시지를 중복 전달하거나 누락하거나 잘라서 전달한 적이 있었고, 디스크 파일만 믿을 수
있었다.

### 1. Committee → Orchestration (구현)

`converged`, `no-real-disagreement`, `conditional` 중 하나의 상태를 가진
`jNNN-verdict.md`를 전달한다.

Orchestration은 실행 디렉터리 최상위에 이를 `source-verdict.md`로 복사하고 수정하지
않는다. `conditional` verdict의 조건은 후속 단계에서 결정한다. Orchestrator는 선택을
`decisions.md`에 기록하고 원래 verdict에 소급해 섞지 않는다.

### 2. Committee → Orchestration (확인)

`needs-evidence` 상태의 `jNNN-verdict-handoff.md`에는 무엇을 관찰할지, 어느 결과가
어느 입장을 뒷받침하는지 미리 정한 `## Check` 블록이 있다.

```markdown
## Check
What: foo.ts:42가 읽기 전에 잠금을 획득하는가
How: 파일을 읽거나 `npm test -- x` 실행
If true: C1의 입장이 맞음
If false: C2의 입장이 맞음
```

**결정 사항: 확인 작업은 Committee 내부에 남는다.** 이것은 Orchestration 실행이
아니므로 run 디렉터리를 만들지 않는다. 루프는 Committee에서 시작하고
`needs-evidence`는 관찰 하나를 요청하는 것이므로 Committee 실행 장치가 처리한다.
결과를 인계 파일 옆의 `jNNN-check-result.md`에 쓰고, 그 파일을 다음 판단 D1의
manifest 항목으로 넣는다.

대개 명령 하나면 끝날 작업에 전체 run 디렉터리를 만들면 Committee 질문 앞에
Orchestration 절차를 붙이는 셈이다. `## Check`가 결과의 의미를 미리 정하기 때문에
관찰 후 같은 논쟁을 다시 열지 않는다.

### 3. Orchestration → Committee (상향 요청)

`escalation-NNN.md`에는 구현하던 일, 막힌 이유, Orchestrator가 이미 확인하고 배제한
것, **Committee가 답해야 할 질문 하나**를 적는다.

이 파일은 다음 판단 D1의 *재료*이지 D1 자체가 아니다. 새 Arbiter가 D1을 쓴다.
막힌 계층이 작성한 문서에는 그 계층의 문제 정의가 들어 있고, 새 판단은 바로 그
틀에서 자유로워야 하기 때문이다. 판단의 Arbiter 노트가 사용자를 위한 문서이며
다음 판단의 원재료는 아니라는 규칙과 같다.

## 교차 검증이 핵심인 이유

첫 Reviewer의 결론으로 끝내지 않는다. 흐름은 다음과 같다.

```text
Implementer ──diff──► Reviewer ──review-1.md──► Orchestrator
                                                    │
                                    ┌───────────────┴───────────────┐
                                    ▼                               ▼
                              기계적 재검사                   두 번째 Reviewer
                         (테스트 실행, diff 읽기)        (새 세션, 같은 diff,
                         Orchestrator가 직접 수행하고       review-1은 보지 않음)
                         수행 사실을 기록)                       │
                                    └───────────────┬───────────────┘
                                                    ▼
                                           일치 ──► 진행
                                           충돌 ──► 상향 요청
```

Reviewer 한 명은 검사 대상 Implementer와 작업 설명, 문제를 보는 틀, 때로는 모델
계열까지 공유한다. 검증 없이 그 의견을 받아들이면 Committee가 막으려는 상관된
판단을 한 계층 아래로 옮긴 것뿐이다.

- **먼저 기계적으로 검증한다.** 명령으로 결론 낼 수 있는 리뷰 주장은 실제 명령을
  실행한다. Orchestrator가 명령과 출력을 기록한다. 무엇으로도 확인할 수 없는 주장은
  아직 발견 사항이 아니다.
- **다음으로 독립 검토한다.** 잘못된 추상화, 확장성 문제처럼 판단이 필요한 주장은
  새 세션의 두 번째 Reviewer가 살핀다. 같은 diff와 작업 설명을 받고, 첫 리뷰를
  읽지 말라는 지시를 받는다. 이는 파일 접근을 막는 격리가 아니라 역할 규칙이다.
  같은 제공자·모델을 써도 되지만, 다른 제공자가 판단의 다양성을 높일 수 있다.
- **의견 충돌은 Committee 질문이다.** 두 독립 리뷰가 무엇을 만들지에 관해 갈리면
  Committee가 답해야 한다. Orchestrator가 임의로 한쪽을 고르지 않는다.

## 완전 자동화와 실제 안전 장치

**목표는 도중에 사람을 기다리지 않고 완료하는 루프다.** 병합, 상향 요청, verdict가
열어둔 결정에 승인 단계를 두지 않는다. 사람은 실행 중이 아니라 이후에 `run.md`,
`decisions.md`, `outcome.md`를 읽는다.

이 경우 안전성은 승인 버튼 대신 다음 세 가지 구조에 달려 있다.

1. **병합 전 별도 리뷰 둘.** 두 Reviewer는 각각 새 세션에서 별도 결과를 작성하고
   서로의 리뷰를 읽지 말라는 지시를 받는다. 같은 모델을 쓰면 결론이 비슷해질 수 있지만,
   의견 하나로 병합하지 않는다.
2. **Orchestrator는 파일 내용을 수정하지 않는다.** Git 작업과 읽기만 수행한다.
   이 때문에 병합 권한을 줄 수 있다. 편집까지 하면 아무도 검토하지 않은 작성자가 된다.
3. **결정은 실행 전에 기록한다.** `decisions.md`는 추가만 할 수 있다. 나중에 어디서
   결정했는지 짚을 수 없다면 명시적으로 내린 결정이 아니다.

## Worktree와 병합

**작업 하나당 worktree 하나, branch 하나.** Worktree는 같은 `.git`을 공유하는 두
번째 작업 디렉터리이며 branch 하나를 checkout한다. 병렬 Implementer가 서로의 수정을
침범하지 않으려면 각자 별도 디렉터리와 branch가 필요하다. 따라서 worktree와 branch의
분할 단위는 하나의 결정이다.

독립 작업이 무엇인지, 같은 파일을 건드려 순차 처리해야 할 작업이 무엇인지는
Orchestrator가 판단한다. 기계적인 결정이 아니다. 잘못 나누면 원래 없던 충돌을
만들어 낸다. 리뷰와 교차 검증을 통과한 뒤 **Orchestrator가 병합**한다.

### 병합 실패는 Implementer에게 돌려보낸다

```text
병합 실패
    │
    ▼
Orchestrator가 병합 중단       ← 대상 branch는 그대로
    │
    ▼
Orchestrator가 원인 진단       ← 읽기만: 파일과 hunk, 양쪽 의도
    │
    ▼
새 Implementer 작업           ← 진단 내용이 작업 설명
    │
    ▼
리뷰 + 교차 검증 + 병합        ← 충돌 해결도 코드 변경
```

Orchestrator가 진단하고 Implementer가 해결한다. 충돌 해결은 편집 작업이고
Orchestrator는 편집하지 않는다는 구분이 핵심이다.

## 루프 종료 조건

루프의 가장 큰 실패는 끝나지 않는 것이다. 사람의 승인 단계가 없으므로 중단 장치를
설계 자체에 넣어야 한다.

| 범위 | 중단 장치 |
| --- | --- |
| 라운드 | 판단당 최대 `maxRounds` 라운드. 좌석 파일에서 3~10으로 정하며 기본값 3. 좌석 Runner가 초과 요청을 `round_above_cap`으로 거부 |
| 라운드 | R2 이후에는 직전 라운드에서 새로운 근거로 입장이 움직였을 때만 진행. 구현 방식에 관한 차이는 추가 라운드 대신 모듈화, 그다음 단순성으로 결정 |
| 체인 | **같은 질문을 Committee에 두 번 보내지 않음** |
| 체인 | 대부분의 갈림길은 Orchestrator가 결정하고 상향 요청하지 않음 |

### 같은 질문은 한 번만

가장 중요한 중단 장치다. 상향 요청 전에 Orchestrator가 체인의 이전 요청을 읽는다.
같거나 실질적으로 같은 질문을 이미 보냈다면 다시 보내지 않는다. Orchestrator가
결정하고 `decisions.md`에 재등장한 질문이라고 기록한 뒤 계속한다.

이유는 비용에 대한 예의가 아니다. **이미 답한 질문을 Committee에 다시 물으면 같은
답이 나온다.** 결과를 바꾸지 못하고 판단 횟수만 쓰며 같은 지점으로 돌아온다.
이 왕복이 무한 루프를 만든다. 라운드 수 제한이 필요한 이유가 체인 크기로 다시
나타난 셈이다. 에이전트에게 "한 번 더 돌아볼까?"라고 물으면 계속 그렇다고 답할
수 있다.

### 대부분의 갈림길은 상향 요청이 아니다

더 큰 효과를 내는 장치는 애초에 상향 요청을 드물게 만드는 것이다. Verdict가 열어둔
기술·라이브러리 선택, 함수 분해, 파일 위치, 이름, 코드 스타일, 오류 처리 방식,
테스트 구조, 그 밖에 verdict의 요구 자체를 바꾸지 않는 선택은 Orchestrator가 묻지
않고 결정한다. `decisions.md`에 기록하고 실행을 이어간다.

상향 요청은 verdict 자체가 문제인 세 경우에만 쓴다. verdict가 해결하지 않은 설계
선택, 무엇을 만들지에 대해 두 독립 리뷰가 충돌한 경우, 코드가 verdict의 전제와
모순되는 경우다.

### Verdict가 없거나 부정확해도 실행을 멈추지 않는다

합의에 실패했거나, 모호하거나, 실제 코드와 맞지 않는 verdict가 나오더라도
Orchestrator가 자기 판단으로 진행하고 이유를 기록한다. 중단은 실행 장치의 고장이나
사람의 개입을 위한 것이지, 불완전한 입력을 위한 것이 아니다.

## 체인과 재구성 방법

의도적으로 **세 번째 디렉터리 트리를 만들지 않는다.** 기존 산출물로 체인을 재구성한다.

- Orchestration 실행의 `source-verdict.md`가 출발한 판단을 가리킨다.
- 판단 없이 시작한 실행에는 출발한 계획을 가리키는 `source-plan.md`가 있다.
- 판단 D1이 원재료가 된 escalation 파일을 가리킨다.
- 이 파일들은 추가만 가능하며 작성 후 수정하지 않는다.

한 체인의 모든 `source-plan.md`는 동일한 바이트를 담는다. 체인 시작 시 해시한
내용이며 체인 로그와 결과 레코드가 설명하는 내용이다. Driver는 각 실행마다 호출자의
파일을 다시 읽지 않고 처음 읽은 바이트를 보관한다. 같은 이름의 두 파일이 서로 다른
내용이고 기록된 해시가 하나에만 맞으면 체인을 재구성할 수 없다. 실행 중 호출자가
원본을 수정하면 다음 단계 시작 전 체인 로그에 경고를 남긴다. 실행은 시작 당시
내용으로 계속하고, Committee에도 살아 있는 파일이 아닌 고정된 사본을 전달한다.

실행 디렉터리의 `source-plan.md`와 `asked-questions.md`는 Driver가 작성하지 않은
텍스트를 그대로 복사한 입력이다. 그 실행이 무엇을 구현했는지 보여주는 기록이
아니다. 실행 이력을 판단하는 코드는 둘을 건너뛴다. 이미 사용된 verdict를 찾는
스캔도 마찬가지다. Plan이 verdict를 언급했다고 해서 그 verdict를 구현한 실행은
아니기 때문이다.

따라서 `j001 → r001 → escalation-001 → j002 → r002`를 어느 쪽에서도 따라갈 수
있고, 그 경로를 세어 상한을 적용한다. 계획에서 출발하면 `plan → r001 →
escalation-001 → j001 → r002`가 된다. 첫 실행이 첫 판단보다 앞서므로 실행 번호가
판단 번호보다 먼저 나간다. 코드는 둘을 독립적으로 번호 매겨 신경 쓰지 않지만,
`jNNN`이 항상 `rNNN`보다 먼저라고 가정하면 이 트리를 거꾸로 읽게 된다.
별도 체인 데이터베이스를 만들면 기존 산출물과 함께 일치시켜야 할 네 번째 대상이 된다.

## 디렉터리 구성

```text
<Documents>/Committee/<repo>/judgement-001/     ← 결정
  j001-arbiter-notes.md
  j001-verdict.md | j001-verdict-handoff.md | j001-error.md
  round-1/ round-2/ round-3/

<Documents>/Orchestration/<repo>/run-001/        ← 사실과 코드
  run.md
  source-verdict.md            judgement-001을 가리킴
  source-plan.md               계획에서 시작한 실행: 판단이 없으므로 가리키지 않음
  findings/f001-<slug>.md
  tasks/t001/{brief,result,blocker,review-1,review-2}.md
  decisions.md
  escalation-001.md            선택 사항; judgement-002의 원재료
  outcome.md

~/.committee/                                    ← 설정; Arbiter는 읽지 않음
  seats.json                   Committee 좌석 구성
  roles.json                   Orchestration 역할 구성
  pins/<repo>/judgement-NNN.json
```

두 산출물 트리는 worktree 밖에 있다. 따라서 worktree를 삭제해도 이력이 남고,
저장소 청결 검사에 예외를 만들 필요가 없다.

## 체인을 시작하는 세 경로

시작 방법은 세 가지이며, 첫 반복을 누가 소유하는지가 다르다.

### 경로 A: 호출한 대화가 첫 판단을 소유

대화에서 `/arbiter-loop`를 호출하면 그 세션이 첫 판단의 Arbiter다. Driver와 같은
max-plus-one 규칙으로 `<Documents>/Committee/<project>/judgement-NNN/`을 확보한다.
다음 번호로 `mkdir`을 시도하고 충돌하면 재시도한다. 디렉터리 생성 자체가 잠금이다.
R1 전에 `adoption-intent.md`에 표준 필드 하나씩을 쓴다.

```text
Problem: <absolute problem file>
Repo: <absolute repository path>
Project: <project>
Judgement: <N>
Cap: <max-judgements>
Nonce: <fresh non-empty nonce>
```

`Nonce:`는 필수다. 인계 파서는 대소문자와 무관하게 평문, 굵게 표시된 줄, 목록 줄의
`Key: value`를 받고 `=`도 허용한다. `## Nonce: X`나 `**Nonce (fixed):** X`는
해석하지 않는다. nonce가 없거나 형식이 틀리면 안전하게 실패한다. 같은 intent
파일에 실제 이어서 실행할 명령도 기록한다.

```text
node loop-run.mjs --detach --from-judgement <absolute dir> --problem <problem file> --repo <repo path> --project <project>
```

그 뒤 세션은 일반 Committee 프로토콜을 실행한다. 정확히 하나의 terminal 파일과
좌석 공개가 끝나면 `jNNN-ready.json`을 원자적으로 작성한다. 필드는 정확히
`judgementNumber`, `terminalFilename`, `terminalSha256`, `intentNonce` 네 개다.
해시는 확정된 terminal 파일의 바이트를 대상으로 하며 nonce는 intent 파일과 같다.
그제야 `--detach`로 후속 실행을 시작한다. 대화가 중간에 죽어도 intent 파일에는
판단 경위와 다시 붙여 넣을 명령이 남는다. 인계된 판단을 첫 반복으로 세며, 같은
인계를 다시 시도해도 중복 실행하지 않는다. 실행이 이미 그 판단을 참조하면
`adopted_judgement_already_used`로 거부한다.

### 경로 B: 플러그인의 Start 탭

Start 탭은 에이전트가 아닌 Driver 실행 경로다. Driver가 첫 판단을 만들고 시작한다.
누가 이미 첫 판단을 넘겨주지 않았다면 Driver가 그것을 중재한다. Driver에는 일반적인
resume 작업이 없다. 대화가 소유했던 완료된 판단은 명시적인
`--from-judgement <absolute-dir>` 인계 경로로만 이어간다.

### 경로 C: 첫 판단 없이 계획에서 시작

`--from-plan <absolute-file>`은 호출자가 준 계획으로 Orchestration 실행을 첫 반복으로
시작한다. 앞에 Committee를 두지 않는다. Committee를 없앤 것이 아니라 뒤로 미룬
것이다. 첫 상향 요청이 생기면 계획의 고정 사본을 배경 정보로 사용해 그 질문을
판단하는 첫 Committee가 열린다. 계획 파일은 절대 경로, 존재, 읽기 가능, 비어 있지
않음 조건을 한 번 검증하고 한 번 읽는다. 바이트를 보관하고 SHA-256을 기록하며,
단계 시작 전 각 실행의 `source-plan.md`를 그 버퍼에서 쓴다. `--from-plan`은
`--problem`, `--from-judgement`와 함께 쓸 수 없다. 셋 모두 첫 반복의 입력을
지정한다. 채택한 판단과 마찬가지로 계획 시작도 `--max-judgements`의 첫 반복 하나를
쓴다.

경로 C는 **CLI 또는 스킬로만 호출한다.** Start 탭에서는 제공하지 않는다. 오래된
Driver가 모르는 `--from-plan`을 플러그인 버튼이 전달하면 `bad_argument`만 내고
아무것도 시작하지 못한다. 테스트도 플러그인 시작 인자에 `--from-plan`이 없도록
고정한다.

## 판단 인계 검증과 Driver 안전성

Driver는 분리 실행 전에 인계 대상을 검증한다. 전달된 경로는 절대 경로이며,
`judgement-NNN`이라는 디렉터리로 존재해야 하고 그 프로젝트에서 가장 큰 번호의
판단이어야 한다. 디렉터리 번호와 일치하는 비어 있지 않은 terminal 파일이 정확히
하나 있어야 한다. `jNNN-ready.json`은 같은 판단 번호와 terminal 파일명을 묶고,
실제 terminal 바이트와 맞는 64자리 16진수 `terminalSha256`, 비어 있지 않은
`intentNonce`를 포함해야 한다. `adoption-intent.md`의 프로젝트와 nonce도 서로
대조한다. 다른 실행이 이미 이 판단을 참조했다면 두 번째 후속 실행을 거부한다.
채택한 판단은 `--max-judgements`의 첫 반복으로 계산한다.

Committee 단계 완료 조건은 terminal 파일과 ready 마커가 함께 있는 것이다.
단계가 terminal을 쓴 뒤 실패하면 Driver는 최대 30초 동안 마커를 다시 확인한다.
끝내 준비되지 않으면 terminal을 버리고 체인 로그에 이름을 기록한다. Driver가 실행한
Committee 단계에는 제한 시간이 있지만 Orchestration 단계에는 기본 제한 시간이 없다.
경로 A의 대화 소유 판단에는 사람이 관여하므로 Driver 타이머를 적용하지 않는다.

분리 실행 경계에서 Driver는 `PASEO_CLI`는 유지하고 `PASEO_AGENT_ID`,
`PASEO_AGENT_CWD`, `PASEO_WORKSPACE_ID`를 제거한다. 호출 대화에 묶인 부모 관계,
작업 디렉터리, workspace가 호출 대화보다 오래 살아야 하는 Driver로 넘어가면 안
되기 때문이다. `--repo`가 `~/.paseo/worktrees/` 내부로 해석되면
`repo_inside_paseo_worktrees`로 거부한다. `weak-bedbug` 사고에서 worktree를 체인
저장소로 오인해 `Committee/weak-bedbug/`, `Orchestration/weak-bedbug/`,
`pins/weak-bedbug/` 트리가 생겼기 때문에 둔 규칙이다.

## Driver 동작

`/arbiter-loop`로 호출하는 `~/.claude/skills/arbiter-loop/loop-run.mjs`가 Driver다.
`/loop`라는 이름은 쓰지 않는다. Claude Code의 반복 간격 스킬이 이미 그 이름을 쓴다.

```text
node loop-run.mjs --problem <file> --repo <path> [--project <name>]
                  [--max-judgements 3] [--judgement-timeout <duration>] [--run-timeout <duration>]
node loop-run.mjs --detach --from-judgement <absolute-dir> --problem <file> --repo <path> [--project <name>]
node loop-run.mjs --detach --from-plan <absolute-file> --repo <path> [--project <name>]
```

`--judgement-timeout`의 기본값은 좌석 파일 `maxRounds`의 라운드당 55분이다.
기본 상한 3이면 `165m`이며 엄격한 제한 시간이다. arbiter-loop 스킬에는 최악의
소요 시간 계산과 라운드가 길어질 것으로 예상할 때 운영자가 값을 늘려야 한다는
책임이 적혀 있다.
`--run-timeout`을 따로 지정하지 않으면 Orchestrator 단계에는 작업 시간 제한이 없다.

Driver는 에이전트 두 종류를 시작하고 그 사이에 파일을 읽는다. Committee 스킬을
따르는 **Arbiter**, Orchestration 스킬을 따르는 **Orchestrator**다. Driver는
스스로 판단하지 않는다. 모든 결정은 둘 중 하나의 몫이며, Driver는 디스크 파일을
보고 멈출 시점만 정한다. 에이전트가 자기 상태에 대해 보고한 말에 기대지 않는다.

Driver가 직접 강제하는 것:

- **Committee 단계에는 파일 둘이 모두 필요하다.** 정확히 하나의 terminal 파일과
  그에 맞는 `jNNN-ready.json` 마커가 있어야 끝난다. Orchestration 단계에는
  `outcome.md`가 필요하다.
- **질문 반복 방지.** 각 실행 전에 이 체인에서 이미 상향 요청한 질문을 모두
  `run-NNN/asked-questions.md`에 쓰고 그 경로를 Orchestrator 프롬프트에 넣는다.
  그래도 같은 질문을 요청하면 Driver가 판단 횟수를 쓰지 않고 중단한다. 질문의
  단어가 어느 정도 겹치는지로 비교하며 의도적으로 "같다" 쪽으로 기운다.
  잘못 같은 것으로 판정하면 Orchestrator 결정 하나만 늘지만, 잘못 다른 것으로
  판정하면 판단 전체를 낭비한다. 실제 강제는 Orchestrator의 보고를 믿지 않고
  escalation 파일을 읽어 거부하는 부분이다. 프롬프트는 조언이며, 그 조언은
  인자 벡터가 아니라 파일 경로로 전달해야 한다. 에이전트가 쓴 질문 문장에 `%`나
  `undefined`가 들어가 인자로 삽입되면 단계 실행 전체가 거부된 적이 있다.
- **반복 상한.** 기본값은 3이다. 채택한 판단과 계획 시작은 Driver가 Committee를
  직접 실행하지 않아도 반복 하나를 쓴다. 완료 메시지에는 Driver가 실제로 실행한
  판단 횟수를 표시한다.
- **지켜보는 사람이 없다.** 두 프롬프트 모두 이 점을 명시한다. 사용자에게 물어봐도
  되는 지침을 그대로 두면 응답할 사람이 없는 실행이 멈출 수 있다.

## 두 계층에 공통인 전송 규칙

두 계층 모두 공식 CLI를 Paseo 에이전트로 실행한다. 옛 기반에서 일주일이 걸린
부분이다. 아래 규칙은 취향이 아니라 실제 장애의 결과다.

- **완료 여부는 실행기 보고가 아니라 파일 시스템으로 판단한다.** 역할이나 위원
  출력이 비어 있지 않고 초기 stub과 다르며 `.done` 표식이 있을 때 완료다.
- **모든 역할과 위원은 비대화형 권한 모드를 쓴다.** 루프의 Claude 역할은
  `bypassPermissions`를 사용하고, 제공자별 역할·좌석 설정에서는 해당 제공자의
  비대화형 모드를 고른다. 단계별 자동 승인기는 멈추면 실행 전체를 조용히
  정지시킬 수 있어 제거했다.
- **`permission`은 기다리는 상태가 아니라 이름 붙은 실패다.** `paseo run`이 계속
  권한 요청을 보고하면 짧은 유예 후 전송 계층이 `blocked_on_permission`을
  기록한다. Driver나 승인기가 무기한 기다리지 않는다.
- **작업 디렉터리, 리뷰, diff, 청결 검사가 경계다.** 에이전트는 설정된 작업
  디렉터리에서 실행되며 구조적 검사로 저장소에 들어갈 변경을 제한한다.
  개별 도구 호출을 허용하는 allow-list나 승인기는 없다.
- **에이전트 실행은 명령줄을 통과하지 않는다.** 빠른 모드를 포함해 모두
  payload-file bridge를 사용한다. 프롬프트는 mode-0600 payload 파일로 전달되고,
  bridge 자식 프로세스는 Paseo 자체 런타임에서 `shell:false`로 시작되며, daemon이
  프로세스 내부에서 에이전트를 생성한다. 이전 CLI 실행 경로는 여러 문제의 원인이라
  제거했다. `shell: true`로 이어 붙인 명령이 판단 ID만 위원 프롬프트 전체로 보낸
  적이 있고, 2056자에서 실제 작업 전달을 거부했으며, 평범한 문장 속 `%` 하나로
  단계 전체가 실패했다. 남은 CLI 인자 벡터(조회, 보관, workspace 목록, label
  검사)는 기계가 생성하지만 여전히 cmd.exe를 지나므로 전송 계층이 따옴표 처리한다.
  호출자 값이 인자 벡터에 닿는 역할 Runner의 두 위치에는 인자 보호 규칙이 남아
  있다. 다른 곳은 진입 시 검증한다. 디렉터리나 프로젝트 이름에 `%`나 줄바꿈이
  있으면 인자 벡터를 만들기 전에 거부한다. 프롬프트를 한 줄로 유지하는 것은
  검색하기 쉬운 로그와 바이트 단위로 비교 가능한 좌석을 위한 스타일 불변식이다.
  CLI 경로와 함께 실행 시 줄바꿈 거부 검사는 폐기했다.
- **출력이 이미 봉인된 worker는 다시 실행하지 않는다.** 이 검사를 건너뛰어 완료된
  근거를 지운 적이 있다.
- **재시작은 한 번 하고 상태를 새로 본다. 타이머로 반복하지 않는다.**
- **Worker가 지시의 출처를 확인할 수 있어야 한다.** 전달 내용은 설치된 스킬과
  파일 경로를 가리키며 프로토콜을 붙여 넣지 않는다. 붙여 넣은 프로토콜은
  프롬프트 인젝션으로 거절됐지만 설치된 프로토콜은 받아들여졌다.

## 현재 상태

| 부분 | 상태 |
| --- | --- |
| Committee 프로토콜 | **입증됨** — 실제 질문의 j002가 D1 → R1 → R2 → 합의 verdict까지 진행 |
| Paseo의 Committee 전송 | **입증됨** — 동시 좌석, 공개 전까지 블라인드 유지 |
| 근거 manifest | **입증됨** — 판단 중 실제 파일 수정 시 검사가 작동해 j001을 중단 |
| 교차 비평(R2) | **입증됨** — 위원이 입장을 바꾸고 이유를 밝힘 |
| Committee 실패 경로 | **입증됨** — 재실행·공개 거부, 절차 오류 파일 |
| 인자 벡터 보호 | **에이전트 실행 경로에서는 폐기, CLI 작업에는 유지** — 모든 실행은 payload-file bridge, 공유 보호 규칙은 조회·보관·목록 앞에 남음. 테스트가 다시 실행 경로 앞에 놓지 못하게 함 |
| R3 | 실행되지 않음 |
| Orchestration 역할 | **입증됨** — run 001: Finder → Implementer → Reviewer → Cross-review → 병합 |
| 교차 검증 | **입증됨** — 기록된 실행에서는 다른 제공자의 두 Reviewer가 각자 테스트 실행 |
| Worktree 격리 | 결함 수정 후 **입증됨** — 프롬프트의 저장소 절대 경로가 Implementer를 메인 checkout으로 보낸 문제를 수정 |
| 병합 실패 → 진단 → 재구현 | **입증됨** — 판단이 실제 필요했던 충돌을 run 002에서 처리 |
| 상향 요청 경로 | 설계됨. 파일 계약은 있으나 아직 실제 요청을 만든 적 없음 |
| Loop Driver | **입증됨** — 실제 체인 다섯 개, 최근 세 개가 무인 상태로 코드를 병합 |
| 조용한 실패 방지 | **구현됨** — 실제 CLI 출력을 캡처한 네 테스트 묶음, `node ~/.committee/tests/run-all.mjs` |
| Label 범위 복구와 중복 방지 | **구현됨** — `paseo ls --label`은 AND이고, nonce 예약으로 Driver·Committee·역할 Runner 세대가 섞이지 않음 |
| 권한 처리 | **구현됨** — 비대화형 모드 사용, 계속되는 권한 요청은 짧은 유예 후 `blocked_on_permission` |

Committee 실행 장치에서도 실제 결함 두 가지를 찾아 고쳤다. `winQuote`는 `%`를
무력화하지 못해 `%VAR%`가 들어 있는 판단 디렉터리에서는 위원이 조용히 잘못된
경로로 실행될 수 있었다. 또 R2 문서는 바이트 단위로 동일해야 하는데 인용문 블록
라벨을 읽는 위원 기준으로 붙여 거짓 설명이 됐다. 둘 다 고쳤지만 여기서는 어떤
판단의 성과로도 돌리지 않는다. 예전 문단은 한 판단의 성과로 적었으나 타임스탬프가
이를 반박했다. 반박 근거는 `test-runners.mjs`의 provenance 절에 남겼고 테스트로도
강제한다. 검증할 수 없는 계보는 없는 것보다 해롭다. 아무도 내리지 않은 결정이
내려진 듯 보이게 만들며, 2000자 한계가 오래 의심받지 않은 이유도 이것이다.

## 확정한 결정

| 질문 | 결정 |
| --- | --- |
| 자동화 | **완전 자동.** 병합·상향 요청·결정에 사람 승인 단계 없음. 끝난 뒤 기록 확인 |
| Worktree 단위 | **작업당 하나**, 각각 자체 branch 보유 |
| 병합 주체 | 리뷰와 교차 검증을 통과한 후 **Orchestrator** |
| Orchestrator의 코드 편집 | **절대 안 함.** Git 작업과 읽기만. 병합 실패는 Orchestrator가 진단하고 새 Implementer가 해결 |
| 상향 요청 권한 | **Orchestrator만.** 어느 방향에도 사람 승인 없음 |
| 체인 반복 방지 | **같은 질문은 두 번 상향 요청하지 않음.** 재등장하면 Orchestrator가 결정하고 기록 |
| 불완전한 verdict | Orchestrator가 판단하여 **계속 진행**하고 `decisions.md`에 기록 |
| 확인 작업 | **Committee 내부에 유지.** `needs-evidence` 확인 결과를 인계 파일 옆 `jNNN-check-result.md`에 쓰고 다음 D1의 재료로 사용. Orchestration run 디렉터리 없음 |

## 테스트

`node ~/.committee/tests/run-all.mjs`는 네 테스트 묶음을 실행한다. 에이전트를 시작하지
않고 토큰도 쓰지 않는다. 공통 전송 라이브러리, Runner, Driver를 수정한 뒤 실행한다.

| 묶음 | 검증 대상 |
| --- | --- |
| `test-transport` | `fixtures-paseo/`에 있는 **실제 캡처 CLI 출력**으로 공통 라이브러리 확인 |
| `test-runners` | 세 Runner의 원본에서 추출한 프롬프트·완료 판정 로직 |
| `test-escalation-brake` | 실제 escalation 파일로 질문 반복 탐지 확인 |
| `test-reopen` | 두 에이전트 실행을 대역으로 바꾼 체인 루프 |

테스트 개수보다 fixture의 진짜 형태가 중요하다. 파서 오류가 몇 시간 동안 아무
오류도 내지 않고 영향을 줬다. 작성자가 예상한 모양의 JSON을 손으로 만든 테스트로는
잡을 수 없었다. `paseo inspect --json`은 네 단계 깊이로 중첩돼 있고, 없는 에이전트에
대해서도 유효한 `{"error":...}` 객체를 돌려준다. 이런 구조를 저절로 생각해 내기는
어렵다. CLI가 바뀌면 fixture를 다시 캡처해야 한다.

## 아직 열린 문제

1. **실제 상향 요청.** 재개 경로는 결정론적 테스트로 검증했다. 상향 요청이 두 번째
   판단을 열어 Arbiter에게 원재료를 전달하고, 반복 질문을 거부한다. 하지만 실제
   Orchestrator가 상향 요청하기로 한 적은 아직 없다. 실제 체인 다섯 개에서는
   Committee가 모든 질문을 해결했다. 문제 진술의 코드 관련 잘못된 주장까지
   D1에서 찾아낸 경우도 있었다. 설계가 작동한 결과지만 반복 질문 검사도 실제로
   발동한 적이 없다는 뜻이다.
2. **사후 감사에 필요한 기록의 충분성.** 실행 중 승인 단계가 없으므로 잘못된
   방향 전환을 확인할 유일한 곳은 `decisions.md`다. 현재 형식만으로 왜 그런 실행이
   이뤄졌는지 재구성할 수 있을지는 아직 검증하지 않았다.
