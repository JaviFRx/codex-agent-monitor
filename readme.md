# Codex Agent Monitor

Extensión de VS Code que muestra las conversaciones principales de Codex, de Claude Code y de Gemini (Antigravity) del proyecto abierto en una lista compacta. Cada fila lleva una etiqueta **CODEX**, **CLAUDE** o **GEMINI**, y un punto marca los chats terminados que aún no has abierto. Cada fila muestra el título real del chat. Un círculo verde indica que está trabajando; los chats sin actividad en curso muestran el tiempo desde su última actividad. La tarea completa y el estado se pueden leer al pasar el cursor. Las conversaciones terminadas siguen visibles hasta pulsar **Acabado** (✓). El panel se sitúa por defecto en la barra lateral izquierda para mantener el chat de Codex abierto a la derecha. Se actualiza automáticamente y ofrece un botón de actualización en su cabecera. También permite editar el nombre real de un chat mediante Codex.

## Requisitos

- VS Code 1.106 o posterior.
- Codex, Claude Code o la extensión Antigravity instalados para que existan sesiones locales que observar.

## Crear e instalar

Desde esta carpeta:

```powershell
npm install
npm test
npm run package
code --install-extension .\codex-agent-monitor.vsix
```

Abre **Agentes IA** desde su icono en la barra de actividad izquierda, o ejecuta **Codex Monitor: Mostrar agentes** en la paleta de comandos. La vista **Actividad** cabe en un ancho reducido; puedes ajustarlo arrastrando el borde de la barra. El chat de Codex queda disponible a la derecha. Si no aparece tras instalar, recarga una vez la ventana de VS Code.

Usa **Buscar chats recientes** para filtrar por título. Pulsa la parte principal de una fila para abrir esa conversación en la barra de Codex. El lápiz **Editar nombre** abre un cuadro con el título actual; al confirmar, cambia el nombre de esa conversación en Codex. Cancelar el cuadro no cambia nada. El botón ✓ es independiente: solo quita la fila del monitor y guarda esa preferencia localmente; no borra el chat de Codex. La lista se conserva al cerrar VS Code, al terminar el turno y aunque los archivos de sesiones dejen de estar disponibles. Si empieza otro turno en una conversación marcada como acabada, vuelve a aparecer. La navegación desde una fila usa la ruta de conversación de la extensión Codex instalada (`/local/<thread-id>`), comprobada en `openai.chatgpt` 26.51002.51308; no es una API pública estable. Si una versión futura cambia esa ruta, la lista seguirá funcionando pero el acceso directo puede requerir una actualización.

VS Code recuerda los paneles que mueves. Si prefieres otra ubicación, arrastra el icono **Agentes IA** a la barra lateral deseada. Para ver chat y monitor simultáneamente, deja el monitor a la izquierda y Codex a la derecha. Desde la versión 0.1.1 se usan identificadores de vista y contenedor que evitan conservar la posición antigua bajo el chat.

La extensión lista los chats locales de Codex, Claude Code y Gemini cuyo directorio de trabajo está dentro de las carpetas abiertas en VS Code. Para Codex lee los archivos JSONL de la carpeta `sessions` de `CODEX_HOME` si está definida, o de `~/.codex/sessions` en otro caso. Para Claude lee los transcripts de `projects` en `CLAUDE_CONFIG_DIR` o `~/.claude`; un turno de Claude sin escrituras durante 30 minutos se da por terminado. Abrir un chat de Claude requiere la extensión `anthropic.claude-code`, y **Editar nombre** añade al transcript el mismo registro de título que usa Claude Code al renombrar.

Para Gemini lee, solo en modo lectura, `conversation_summaries.db` en `~/.gemini/antigravity`, donde la extensión Antigravity anota el título, el estado, las carpetas y las fechas de cada conversación; los subagentes que lanza una conversación no se listan, pero mientras alguno sigue trabajando la conversación aparece en curso, aunque Antigravity la anote como inactiva. Un turno sin cambios durante 30 minutos, ni de la conversación ni de sus subagentes, se da por terminado. La lectura usa el SQLite incluido en VS Code, sin dependencias añadidas. Abrir un chat de Gemini requiere la extensión `google.google-antigravity` y usa su comando `antigravity.openConversation`, comprobado en la versión 1.13.0; no es una API pública estable. **Editar nombre** pide el cambio al servicio local de conversaciones de Antigravity, que debe estar en ejecución; el monitor nunca escribe en sus archivos. Si la base no se puede leer, los chats de Codex y Claude siguen apareciendo y la vista indica el motivo.

Un turno de Codex permanece en curso desde su inicio hasta que Codex registra su finalización o cancelación, aunque transcurran varios minutos sin eventos nuevos. Cada archivo se atribuye a la sesión que lo creó; los metadatos heredados dentro de un subagente no reemplazan la actividad de la conversación principal. Si la fuente no está disponible, la vista muestra ese estado y conserva los chats pendientes. Los textos de las tareas se insertan como texto, sin interpretar HTML.

En el primer uso se incorporan los chats principales con actividad en las últimas 48 horas, incluidos los ya terminados. Desde entonces se conservan las conversaciones con actividad nueva hasta que se marquen como acabadas. Los subagentes no aparecen en la lista.

## Uso en la barra de estado

La extensión muestra en la barra de estado cuánto llevas gastado de los límites de cada motor, por ejemplo **Codex Sem 98% · 3d 22h**, **Claude 5h 42% · Sem 16% · 5d 8h** y **Gemini 5h 46% · Sem 11% · 6d 23h**: el porcentaje usado de la ventana de 5 horas y de la semanal, y el tiempo que falta para el reinicio semanal. El fondo pasa a aviso desde el 75 % y a error desde el 90 % del límite más lleno. Al pasar el cursor se ven todos los límites con su hora de reinicio; un clic los actualiza. Solo aparecen los motores que usas en ese equipo, y cada elemento se puede ocultar desde el menú contextual de la barra.

- **Codex** se pide al `codex app-server` que trae la extensión de Codex, la misma consulta que hace la app de Codex: usa tu sesión de Codex y pregunta los límites actuales de la cuenta. Si la extensión de Codex no está instalada, se usa el último registro que Codex anotó en sus archivos de sesión, que puede estar desfasado: las versiones recientes de Codex ya no anotan ahí los límites.
- **Gemini** se pide al servicio local de Antigravity (`127.0.0.1`), que debe estar en ejecución. El elemento agrupa los modelos Gemini; los demás grupos de modelos de Antigravity aparecen al pasar el cursor.
- **Claude** se consulta a `api.anthropic.com` con la credencial que Claude Code guarda en `.credentials.json` (en `CLAUDE_CONFIG_DIR` o `~/.claude`). La credencial solo se envía a esa dirección. Si Claude Code la guarda en el llavero del sistema en lugar de en ese archivo, el elemento no aparece.

`codexAgentMonitor.usage.engines` elige qué motores se muestran; quitar uno detiene también sus consultas. `codexAgentMonitor.usage.refreshMinutes` (5 por defecto) fija cada cuánto se consulta el uso de Codex, Claude y Gemini.

Todas las ventanas de VS Code comparten la última respuesta de cada servicio, así que solo una de ellas consulta cada servicio en cada intervalo y una ventana nueva muestra el dato sin preguntar otra vez. Si un servicio falla, la barra sigue mostrando las últimas cifras con el icono de historial y, al pasar el cursor, la hora de esos datos y la del siguiente intento. Tras cada fallo seguido espera más antes de volver a preguntar: con el intervalo por defecto, 5, 10, 20, 40 y después 60 minutos. Si la API de Claude responde **429** (demasiadas consultas para la cuenta), la barra espera lo que indique la cabecera `Retry-After` o, si no la envía, ese mismo escalonado; mientras tanto, un clic no adelanta la consulta. Sin cifras anteriores, el elemento muestra un reloj en lugar del aviso.

## Privacidad y otros equipos

El VSIX es local. Para usarlo de forma privada en otros equipos, copia `codex-agent-monitor.vsix` y ejecuta **Extensions: Install from VSIX…** desde la paleta de cada VS Code, o `code --install-extension codex-agent-monitor.vsix`. No es necesario copiar el proyecto ni instalar Node.js.

La extensión se publica en Marketplace como `JaviFRX.codex-agent-monitor`. Activa Settings Sync con **Extensions** incluido e inicia sesión con la misma cuenta de VS Code en tus equipos para instalarla automáticamente. También puedes instalar un archivo VSIX desde la paleta mediante **Extensions: Install from VSIX…**.

Los títulos se leen de `session_index.jsonl`, en la misma carpeta de datos de Codex. **Editar nombre** utiliza la solicitud `thread/name/set` del servidor local de Codex; requiere la extensión Codex instalada y una conversación local accesible. No modifica el índice directamente ni guarda un alias exclusivo del monitor. Los títulos se actualizan al renombrar un chat y se conservan si el índice deja de estar disponible. Si una conversación aún no figura en el índice, se usa su tarea como título de respaldo. El lápiz y el botón ✓ aparecen al pasar el ratón o enfocar la fila con el teclado.

Los registros de Codex, Claude y Gemini, los extractos de tareas y las filas marcadas **Acabado** permanecen en cada equipo. El monitor no envía esos datos a Settings Sync ni a servicios externos; el cambio de nombre de un chat de Gemini se envía únicamente al servicio de Antigravity en este mismo equipo (`127.0.0.1`). Las únicas consultas que salen del equipo son las de uso, descritas arriba: la de Claude a `api.anthropic.com` y la de Codex, que hace el propio `codex app-server` con tu sesión de Codex hacia OpenAI. Ninguna incluye datos de tus chats. Las cifras de uso que comparten las ventanas se guardan en `usage.json`, dentro del almacenamiento global de la extensión en este equipo, sin la credencial.

## Desarrollo

`src/activity-store.js` descubre y sigue la actividad local. `src/antigravity.js` lee la base de Antigravity y renombra sus chats; `CODEX_AGENT_MONITOR_ANTIGRAVITY_DIR` sustituye su carpeta de datos, y las pruebas la usan para no leer la real. `src/extension.js` conecta el almacén con VS Code, y `src/monitor-view.js` representa las tarjetas en la vista. `src/codex-app-server.js` hace una petición a un `codex app-server` de corta duración, para renombrar chats y para leer el uso. `src/usage.js` obtiene el uso de cada motor y `src/usage-bar.js` lo lleva a la barra de estado. El paquete generado no necesita dependencias de ejecución.
