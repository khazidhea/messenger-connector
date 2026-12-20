# messenger-connector

Self-hosted MCP server: Claude reads the Telegram and WhatsApp chats the owner opened. Setup and promises to users: [README.md](README.md).

- TypeScript runs without a build: imports end in `.ts`, only erasable syntax. Check with `npm run check`.
- Claude reaches messengers only through `src/gateway.ts`, which applies the owner's chat choice and the sending switch. Do not call a messenger from `src/mcp.ts`.
- Never log message text, chat titles, phone numbers, tokens or the password.
- Baileys and mtcute are pinned exactly; read the release notes and security advisories before an upgrade.
- The admin page is `src/pages.ts` plus `assets/`; its look follows `DESIGN.md` of azamat.ai (tokens, Onest). No inline scripts or styles: the CSP forbids them.
- The admin page and user errors are in Russian, tool descriptions in English.
- A push to `main` publishes the image that users' servers pull by themselves.
