# test-auto-marker — 우리 반 답안지

학생이 태블릿에서 이름을 고르고 답안을 제출하면, 선생님이 **시험 마무리**를 누르는 순간 자동 채점되어 표로 정리되는 웹앱입니다.

- 설치 방법과 사용법: [설치안내.md](설치안내.md)
- 구성: 정적 웹 페이지(GitHub Pages) + Firebase Realtime Database / Authentication
- `firebase-config.js` 에 Firebase 설정값을 넣어야 동작합니다. `database.rules.json` 은 Firebase 콘솔의 규칙 탭에 붙여 넣는 보안 규칙입니다.
- `vendor/qrcode.mjs` 는 QR 코드 생성 라이브러리 [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4 (MIT 라이선스, Kazuhiko Arase)입니다.
