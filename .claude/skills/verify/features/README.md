# Feature map

| Feature | File | Drive |
| --- | --- | --- |
| Chat replies (allowed sender only, long replies in parts) | [chat.md](chat.md) | `tests/app.test.ts` |
| Memory notes | [memory.md](memory.md) | `tests/app.test.ts` |
| Ask-first approval | [ask-first.md](ask-first.md) | `tests/approval.test.ts` |
| Morning brief | [brief.md](brief.md) | `tests/brief.test.ts` |
| STOP and RESUME | [stop-resume.md](stop-resume.md) | `tests/app.test.ts` |
| Proactive texts and follow-ups | [proactive.md](proactive.md) | `tests/proactive.test.ts`, `tests/proactive-sources.test.ts` |

Not mapped yet: reminders, location, web, calendar, email, fleet request, computer. Each has its own test file under `tests/`.
