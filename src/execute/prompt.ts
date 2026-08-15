import type { ProjectConfig } from "../config";
import type { TriageResult } from "../types";

export function buildExecutePrompt(
  triage: TriageResult,
  project: ProjectConfig,
  branch: string,
  taskId: string,
): string {
  const acceptance =
    triage.acceptance.length > 0
      ? triage.acceptance.map((item) => `- ${item}`).join("\n")
      : "- (el triage no dejó criterios explícitos: usá tu criterio y dejalo escrito en el PR)";

  return [
    `Trabajás en el repo ${project.slug}, en un worktree limpio, sobre la rama ${branch}`,
    `creada desde ${project.base}. Nadie más toca este directorio.`,
    "",
    "TAREA:",
    triage.spec,
    "",
    "CRITERIOS DE ACEPTACIÓN:",
    acceptance,
    "",
    "CÓMO TRABAJAR:",
    "1. Leé el código antes de escribir. Seguí las convenciones que ya existen en el repo",
    "   (estilo, naming, estructura de carpetas, densidad de comentarios).",
    "2. Implementá el cambio más chico que cumpla los criterios. Nada de refactors de paso.",
    "3. Si hay tests o linter en el proyecto, corrélos sobre lo que tocaste.",
    "4. Si una decisión de diseño cambia la forma de la solución y no la podés resolver solo,",
    "   usá la tool `ask` del server MCP `mandado` en vez de adivinar.",
    "5. Si algo te bloquea del todo, avisá con la tool `notify` y explicá qué falta.",
    "",
    "CÓMO CERRAR (obligatorio, si no, el trabajo se pierde):",
    `1. git add -A && git commit -m "<mensaje en imperativo, una línea>"`,
    `2. git push -u origin ${branch}`,
    `3. gh pr create --base ${project.base} --head ${branch} --title "<título>" --body "<qué cambia, por qué, cómo probarlo>"`,
    "4. Terminá tu último mensaje con la URL del PR, sola, en la última línea.",
    "",
    "REGLAS:",
    "- No mergees, no cierres PRs, no toques otras ramas, no salgas del worktree.",
    "- No agregues coautores ni menciones a asistentes de IA en el commit ni en el PR.",
    `- Referencia interna de la tarea: ${taskId}.`,
  ].join("\n");
}
