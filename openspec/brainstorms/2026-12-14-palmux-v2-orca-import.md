# Brief: palmux v2.0.0, what to import from Orca

Date: 2026-12-14. Source: the owner's comments on the comparison page `palmux-vs-orca.html` (visual-explainer gallery), given in the session that produced this change. They are quoted as the owner wrote them (pt-PT), each followed by the decision it records.

## Decisions on the comparison's "borrow" list

1. "Needs you" alerts: "quero, e preciso". **In.**
2. Send review comments straight to a terminal: "meh, não é necessário da forma que tenho isto feito. como está, está bem." **Out.**
3. Worktree per task: "não quero." **Out.**
4. Kitty graphics: "isto sim, quero, já temos algo, mas era uma versão muito alpha/beta, temos de melhorar. e fazer com que ela funcione dentro do tmux, porque não funciona." **In**, and images must work inside tmux.
5. Agent usage at a glance: "not necessary, para o meu use case em concreto." **Out.**

## New items from the owner

- A chat UI that mirrors the real agent chat running in palmux > tmux (screenshot: Orca's chat beside Claude Code's terminal). "pode ser algo ad-hoc, por plugin, ou claude mode. só estou preocupado pelo claude, mas essencialmente, algo custom, específico para um ou dois use cases." **In**: Claude Code first.
- "better more compact and minimal UI. o orca faz isto bem." **In.**
- "uma sidebar idêntica ao que eles têm e fazem. mas mantê-la colapsável." **In.**
- Orca's server-side shell daemon, "MAS, quero que isto funcione como processo, em máquinas tipo workstations/docker containers que não têm um systemctl". **In**: a plain process, no service manager required.
- Orca's rich editor and its markdown viewing and editing experience. **In.**
- A desktop app for every OS and mobile apps (Android, Linux, macOS, Windows; "iphone para já não"), with Home Assistant-style home and external addresses, and dictation ("Whispermode") working on the home address over http. "quero planear, mas não quer dizer que o vá implementar agora. quero criar a openspec, e nada mais, para já." **Specified, not built.**
- "uma espécie de MCP, e Skill", reachable from the palmux website through a link with "agent only instructions" leading to `palmux-skill-and-mcp.txt`, containing the whole skill. **In.**
- "tudo o resto que sejam quick / easy wins para o palmux, é adicionar à lista de coisas a fazer." **In**: a short quick-win list.

The owner asked for all of it in ONE change named `palmux-v2-0-0`.
