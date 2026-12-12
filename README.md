# Classroom — Smart Online Classroom & Examination

A Cloudflare Workers classroom starter with independent Durable Object rooms, WebSocket presence/chat/signaling, WebRTC media, teacher access code, session rejoin, and timed multiple-choice exams.

## Architecture
- **Cloudflare Workers**: API, authentication, static app routing.
- **Durable Objects (SQLite-backed)**: one isolated object per six-character room code; room state, members, chat, exam and submissions survive Worker restarts.
- **WebSocket**: live presence, chat, heartbeat, and WebRTC signaling.
- **WebRTC**: peer-to-peer camera, microphone and screen sharing.
- **Static Assets**: responsive RTL Persian interface in `public/`.

## Deploy
Requirements: Cloudflare account and Node.js.

```bash
npm install
npx wrangler login
```

Set the teacher password as a Cloudflare secret (never commit it to Git):
```bash
npx wrangler secret put HOST_ACCESS_CODE
```
Paste the teacher access code when prompted.

Generate and set a separate signing secret:
```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
npx wrangler secret put AUTH_SECRET
```
Paste the generated random value when prompted.

Deploy:
```bash
npm run deploy
```

Local development: create a local-only `.dev.vars` file (never commit it):
```env
HOST_ACCESS_CODE=your-local-teacher-code
AUTH_SECRET=your-long-random-signing-secret
```
Then run `npm run dev`.

## First-use flow
1. Open the deployed site.
2. Select **ورود معلم** and enter the teacher access code.
3. Create a new session. A six-character room code is shown.
4. Share the room code or generated join URL with students.
5. Students enter their name and room code.
6. Use the exam builder to add multiple-choice questions, select the correct option, set a duration, save, and start the exam.
7. Students can reconnect using **بازگشت به جلسه** on the same browser/device.

## Current implementation notes
- Room codes are six characters; each room maps to its own Durable Object.
- Room state and chat are stored in Durable Object storage.
- The Worker issues signed 12-hour session tokens.
- Teacher authentication is checked server-side using the `HOST_ACCESS_CODE` secret.
- WebSocket heartbeat runs every 10 seconds.
- Exam answers are checked on the server; correct-answer indexes are not sent to student clients.
- WebRTC currently uses public STUN servers. Some networks require a TURN service; configure TURN credentials in the `iceServers` list in `public/index.html`.
- Peer-to-peer media performance depends on participants' networks and devices. For large classes, use an SFU media server rather than a full mesh.
- This starter does not yet include persistent user accounts, cloud recording, file uploads, teacher moderation controls, or a TURN relay service.

## Security
Do not put `HOST_ACCESS_CODE`, `AUTH_SECRET`, or private credentials in source files, GitHub commits, or the public frontend. Rotate secrets if exposed. Use HTTPS for camera, microphone, and screen-sharing permissions.
