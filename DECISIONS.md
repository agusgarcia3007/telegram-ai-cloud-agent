# Decisiones

Lo que la spec dejaba abierto y cómo se resolvió. Si cambiás algo de acá, actualizá
esto también.

## `--approve-for-me` en vez de `--full-auto`

La spec pedía `codex exec --full-auto`. En Codex CLI 0.147 ese flag no existe más en
`exec`. El reemplazo es `--approve-for-me`: sandbox `workspace-write` con las
aprobaciones ruteadas por revisión automática.

No es cosmético. Con `-s workspace-write -c approval_policy="never"`, **toda llamada
a una tool MCP muere con `user cancelled MCP tool call`** — probado, el server ni
llega a recibir el request. Sin `--approve-for-me` no hay `notify` ni `ask`.

Se mantiene la restricción de la spec: nunca `danger-full-access`.

Efecto secundario: la revisión automática puede rechazar comandos que considere
riesgosos. Si una tarea falla por eso, aparece en el log del agente y el worktree
queda para inspección.

## El MCP server no corre dentro del proceso de mandado

La spec decía que el server corre en el proceso de `mandado` para no exponer el
token del bot. Codex arranca los MCP servers stdio como subprocesos propios, así que
literalmente no se puede.

Se resolvió partiéndolo en dos:

- `src/mcp/stdio.ts` — un proceso flaco que Codex arranca. No tiene el token del bot
  ni sabe a qué chat escribe. Solo traduce JSON-RPC a HTTP.
- `src/mcp/bridge.ts` — corre **sí** dentro de `mandado`, tiene el token, resuelve el
  chat destino y mantiene los `ask` abiertos.

El puente es HTTP sobre `127.0.0.1` (nunca `0.0.0.0`), autenticado con un UUID por
tarea que se registra al empezar y se da de baja al terminar. El agente ve la URL y
el token en el entorno del subproceso MCP, no en su shell.

`notify_file` solo acepta rutas de adentro del worktree de la tarea.

## JSON-RPC a mano, sin SDK de MCP

La spec pedía deps mínimas. El subconjunto del protocolo que hace falta
(`initialize`, `tools/list`, `tools/call`, `ping`) son ~120 líneas. La única
dependencia del proyecto es Elysia.

## Elysia solo para `/health` y el puente

Como anticipaba la spec, la v1 con long polling casi no necesita servidor HTTP. El
que hay escucha solo en loopback y expone `/health` y `/bridge/:tool`. Puerto al azar
salvo que fijes `MANDADO_PORT`.

## Triage en un directorio vacío

El triage corre `codex exec` con `-s read-only --skip-git-repo-check` en
`<data_dir>/triage`, que está vacío. No necesita ver ningún repo: recibe el texto, la
lista de proyectos y el default del chat. Menos superficie para una inyección.

## Batching: ventana deslizante con techo

La spec pedía 3 segundos. Está implementado como debounce —cada mensaje nuevo
reinicia la ventana— con un techo duro de 30s desde el primer mensaje, para que una
catarata larga de reenviados no postergue el flush indefinidamente.

## El offset se confirma antes de procesar

`Poller` avanza el offset en SQLite apenas recibe el update, antes de manejarlo. Si
un mensaje rompe el handler, se pierde ese mensaje en vez de quedar reintentándose
para siempre y trabando la cola.

## Corrección del triage

"Corregir" deja el pendiente en estado `awaiting_correction`. El siguiente mensaje de
texto de ese chat se toma como corrección y se vuelve a triagear. La corrección entra
al prompt **fuera** del bloque delimitado del cliente y marcada como instrucción del
dueño del bot: viene de la allowlist, no del tercero.

Si hay varios pendientes esperando corrección en el mismo chat, gana el más reciente.

## Rate limit

Ventana deslizante de una hora por usuario, contada en SQLite (`rate_events`), sobre
pedidos ingresados —no sobre tareas ejecutadas—, así que también frena los pedidos que
mueren en el triage. Default 10/hora.

## Timeout y limpieza

`task_timeout_sec` (default 1800) mata el proceso de Codex con SIGKILL. El worktree
**no** se borra cuando algo falla: queda en disco y la ruta va en el mensaje de error.
Solo se limpia (`git worktree remove` + borrar la rama local) cuando el PR se abrió.

## Detección del PR

Primero se busca una URL `.../pull/<n>` en el último mensaje del agente. Si no está,
se corre `gh pr view --json url` dentro del worktree. Si tampoco, la tarea se marca
como fallida aunque el agente haya dicho que terminó, y el worktree queda.

## Streaming

En `live` se manda un solo mensaje y se edita, con throttle de 2.5s y una ventana de
las últimas 12 líneas. En `minimal` no se manda nada hasta el resultado final.

## Rama base

Se arranca desde `origin/<base>` si existe, y si no desde `<base>` local. El `git
fetch` previo es de mejor esfuerzo: sin red o sin remoto, se sigue con lo que haya.

## Transcripción

`Transcriber` con dos implementaciones (Deepgram y Whisper), elegibles por
`[transcription] provider`. Si falta la key del provider elegido, el audio se rechaza
con un mensaje claro (`TranscriptionUnavailable`) en vez de fallar en silencio.

Video sin pista de audio: se corta con un mensaje explícito, no se intenta transcribir
nada.

## Fotos y documentos

No se transcriben ni se leen: se guardan en `<data_dir>/requests/<id>/` y la ruta se
le pasa al triage como adjunto disponible. El agente decide si los abre.
