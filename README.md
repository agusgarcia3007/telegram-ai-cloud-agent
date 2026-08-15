# mandado

Un bot de Telegram que recibe pedidos informales —texto, audios, videos, mensajes
reenviados de WhatsApp— y vuelve con un pull request.

El nombre es literal: le mandás a hacer un mandado y vuelve con el resultado.

```
vos    ▸ [reenviado de Cliente] che el botón de guardar no anda en el celu,
         se ve cortado abajo de todo

bot    ▸ ⏳ learnbase · m8k2x-4f9q1
         💭 reviso el layout del formulario
         ⚙️ rg "guardar" src/
         📝 src/components/course-form.tsx
         ⚙️ bun test

bot    ▸ ✅ learnbase
         https://github.com/agus/learnbase/pull/412
```

Un mensaje entra, un PR sale, o falla y te dice por qué. No hay TUI, no hay
sesiones persistentes, no hay chat con el agente. Esa restricción es el producto.

---

## ⚠️ Antes que nada: qué estás instalando

**La allowlist de user IDs es la única barrera de acceso.** Cualquiera que entre a
esa lista puede hacer que un agente de código ejecute comandos y escriba archivos
en la máquina donde corre `mandado`.

Además, el sistema toma texto escrito por terceros (tus clientes, reenviado por
vos) y lo mete en un pipeline con un agente. Eso es inyección de prompts por
diseño. Las mitigaciones están abajo, pero ninguna es perfecta.

Corré esto en una máquina dedicada, con un usuario Linux de bajo privilegio, sin
sudo, sin credenciales de producción y con un `gh` autenticado con un token del
alcance mínimo posible.

---

## Requisitos

- [Bun](https://bun.sh) (última estable)
- [Codex CLI](https://github.com/openai/codex) 0.147 o más nuevo, ya logueado
- `git` y `gh` (autenticado: `gh auth login`)
- `ffmpeg` (solo si vas a mandar videos)
- Un bot de Telegram creado con [@BotFather](https://t.me/BotFather)

## Instalación

```bash
git clone https://github.com/agusgarcia3007/telegram-ai-cloud-agent.git mandado
cd mandado
bun install

cp mandado.toml.example mandado.toml   # proyectos, allowlist, límites
cp .env.example .env                   # token del bot y keys

bun start
```

Para saber tu user ID de Telegram, escribile a [@userinfobot](https://t.me/userinfobot).

## Configuración

`mandado.toml` tiene la config que se puede commitear (en un repo privado):
allowlist, proyectos, límites. Los secrets van en `.env` y nunca en el TOML.

```toml
[bot]
allowed_user_ids = [123456789]
stream_mode = "live"          # live | minimal
max_concurrent_tasks = 2

[transcription]
provider = "deepgram"          # deepgram | whisper | none

[[projects]]
slug = "learnbase"
path = "/home/agus/dev/learnbase"
base = "main"
description = "Plataforma de cursos online. Bun, Elysia, Postgres."
chat_ids = [-1001234567890]    # opcional: este chat va siempre a este proyecto
```

Está todo comentado en `mandado.toml.example`.

## Cómo funciona

```
Telegram (long polling)
  │
  ├─ guard: allowlist de user IDs  ──► descarta en silencio
  │
  ├─ ingest: normaliza el mensaje a un Request
  │    ├─ texto / caption
  │    ├─ voice, audio      → transcribir
  │    ├─ video, video_note → ffmpeg extrae audio → transcribir
  │    ├─ document, photo   → guardar en disco, pasar la ruta
  │    └─ reenviados        → agrupar por ventana de 3s, concatenar
  │
  ├─ triage: codex exec --output-schema, sandbox read-only
  │    └─ { project, intent, spec, acceptance, confidence }
  │
  ├─ gate: si la confianza no alcanza → pregunta con botones y espera
  │
  ├─ execute: git worktree nuevo + codex exec --approve-for-me
  │    └─ el agente implementa, commitea y abre el PR con gh
  │
  └─ notify: el agente usa las tools del MCP server de mandado
       └─ el mensaje aparece en tu chat
```

### El batching de reenviados

Un WhatsApp reenviado a Telegram llega como N mensajes en milisegundos. `mandado`
los junta en un solo pedido con una ventana de 3 segundos (configurable), con un
techo duro de 30s para que una catarata larga no postergue el flush para siempre.

### Las tools que ve el agente

El agente que corre tu tarea tiene un MCP server llamado `mandado` con tres tools:

| tool | qué hace |
|---|---|
| `notify(text)` | manda un mensaje a tu chat |
| `notify_file(path, caption?)` | manda un archivo (solo de adentro del worktree) |
| `ask(question, options[])` | pregunta con botones y **bloquea** hasta que respondas |

`ask` es la pieza que evita el 90% de la necesidad de una TUI. Un agente que puede
preguntar "¿lo hago en el módulo A o el B?" no necesita que le mires la pantalla.

El agente nunca ve el token del bot ni sabe a qué chat escribe: el MCP server es un
proceso flaco que reenvía todo por loopback al proceso de `mandado`, autenticado
con un token que vive lo que dura la tarea.

## Comandos del bot

| comando | qué hace |
|---|---|
| `/start`, `/help` | qué hace el bot y qué proyectos hay |
| `/status` | cuántas tareas corriendo y cuántas en cola |

Todo lo demás es simplemente mandar el pedido.

Cuando el triage no está seguro, el bot te muestra lo que entendió con tres
botones: **Dale**, **Cancelar**, **Corregir**. Con "Corregir" le mandás un mensaje
diciendo qué está mal y vuelve a interpretar el pedido con esa corrección.

## Seguridad

1. **El texto del cliente nunca es el prompt.** Pasa por un triage read-only que
   emite JSON estructurado. Lo que llega a la ejecución es el `spec` generado, no
   el texto crudo. En el prompt de triage el texto va delimitado y marcado como
   dato, con los delimitadores neutralizados si aparecen adentro.
2. **Nunca `--sandbox danger-full-access`.** La ejecución usa `--approve-for-me`,
   que corre en sandbox `workspace-write`.
3. **El worktree es la frontera.** Rama nueva, directorio nuevo, siempre. El
   checkout principal no se toca.
4. **Sin merge automático, nunca.** `gh pr create` y listo. El diff lo leés vos.
5. **Rate limit por usuario** (default: 10 pedidos por hora) para que una cuenta
   comprometida no te queme la cuota en minutos.
6. **Usuario dedicado de bajo privilegio.** Esto no lo hace el código: lo hacés vos
   al instalar.

Los mensajes de gente fuera de la allowlist se descartan sin responder: contestar
"no tenés permiso" confirmaría que el bot existe.

## Operación

- El estado vive en `mandado.db` (SQLite). El offset de polling se persiste, así
  que reiniciar no reprocesa mensajes viejos.
- Las tareas que quedaron en vuelo cuando el proceso murió se marcan como fallidas
  al arrancar.
- Cuando una tarea falla o se pasa del timeout (`task_timeout_sec`, default 1800),
  el worktree **queda** en disco y el mensaje de error incluye la ruta.
- Hay un `/health` en loopback: `curl http://127.0.0.1:<puerto>/health`. El puerto
  se elige solo salvo que fijes `MANDADO_PORT`.

## Desarrollo

```bash
bun run dev        # con --watch
bun test
bun run typecheck
```

## Fuera de alcance (v1)

Integración directa con WhatsApp (el reenvío manual es la feature), modo TUI,
sesiones interactivas, multi-usuario real con roles, agentes que no sean Codex
(la interfaz `Agent` existe para agregarlos), web UI.

## Licencia

MIT.
