# Changelog

## 0.5.6

- Círculo rojo sólido parpadeante cuando Claude espera una respuesta (`AskUserQuestion`) o la aprobación de un plan (`ExitPlanMode`), y cuando Codex solicita datos con `request_user_input`. Al recibir la respuesta vuelve al indicador de actividad. Con movimiento reducido, el círculo rojo permanece fijo.

## 0.5.5

- Un chat de Claude vuelve a mostrar el círculo de «en curso» cuando retoma el trabajo sin un mensaje nuevo tuyo: al recibir el resultado de una herramienta, al llamar a otra, al lanzar una petición a la API o al reintentar tras un stop hook. Antes el turno se quedaba como terminado.
- Un chat de Claude sigue «en curso» mientras trabaja alguno de los subagentes que ha lanzado, aunque la conversación principal ya haya cerrado su turno. Un subagente sin cambios durante 30 minutos deja de contar.

## 0.5.4

- El uso de Codex se pide en vivo al `codex app-server` de la extensión de Codex (`account/rateLimits/read`), como hace la app de Codex. Las versiones recientes de Codex ya no anotan los límites en los archivos de sesión, así que la barra mostraba la última cifra anotada, que podía tener días: por ejemplo, 78 % cuando la cuenta ya estaba al 100 %.
- Codex se consulta como Claude y Gemini: cada `refreshMinutes`, con la respuesta compartida entre ventanas y la misma espera tras un fallo, durante la que se conservan las últimas cifras. Si la cuenta tiene límites propios de algún modelo, aparecen al pasar el cursor.
- Sin la extensión de Codex instalada, se sigue leyendo el último registro de los archivos de sesión.

## 0.5.3

- El uso de Codex vuelve a aparecer cuando las sesiones modificadas más recientemente no anotan límites (chats importados o retomados, con `rate_limits: null`). Antes solo se miraban las tres sesiones más recientes y, si ninguna tenía límites, el elemento de Codex se ocultaba. Ahora se busca hacia atrás en las sesiones de la última semana hasta dar con el registro más reciente, y lo ya leído de cada archivo se recuerda mientras no cambie.

## 0.5.2

- Un 429 de la API de Claude ya no deja la barra con el aviso: se respeta la cabecera `Retry-After` y, si no llega, se espera cada vez más entre intentos (5, 10, 20, 40 y 60 minutos con el intervalo por defecto). Durante esa espera un clic no lanza otra consulta.
- Si Claude o Gemini fallan, la barra conserva las últimas cifras con el icono de historial e indica en el tooltip su hora y la del siguiente intento. Un límite cuyo reinicio ya ha pasado se muestra a cero. Sin cifras previas, un 429 muestra un reloj en lugar del aviso.
- Las ventanas de VS Code comparten la respuesta en el almacenamiento global de la extensión: solo una consulta cada servicio en cada intervalo, y una ventana nueva usa el dato reciente en lugar de preguntar otra vez.

## 0.5.1

- Un chat de Gemini sigue mostrando el círculo de «en curso» mientras trabaja un subagente que ha lanzado. Antigravity anota la conversación principal como inactiva al delegar, y el monitor la daba por terminada.
- La última actividad de un chat de Gemini cuenta también la de sus subagentes, de modo que un subagente que trabaja más de 30 minutos no cierra el turno.

## 0.5.0

- Muestra también las conversaciones de Gemini que crea la extensión Antigravity, con la etiqueta GEMINI. Abrir y renombrar funcionan igual que con Codex y Claude.
- Los subagentes de Antigravity no se listan, y un turno de Gemini sin cambios durante 30 minutos se da por terminado.
- Si la base de Antigravity no se puede leer, la vista indica el motivo y sigue mostrando los demás chats.
- Nueva barra de estado con el uso de los límites de Codex, Claude y Gemini: ventana de 5 horas, semanal y tiempo hasta el reinicio. Se activa al arrancar VS Code, sin abrir el panel.
- Ajustes `codexAgentMonitor.usage.engines` y `codexAgentMonitor.usage.refreshMinutes`. El uso de Claude se consulta a `api.anthropic.com` con la credencial local de Claude Code; quitar `claude` de la lista evita esa consulta.

## 0.4.0

- Actualiza la versión de la extensión y la identificación del cliente de Codex a 0.4.0.
- Mantiene las funcionalidades de la versión 0.3.1.

## 0.3.1

- Muestra también las conversaciones locales de Claude Code del proyecto abierto.

## 0.3.0

- Primera versión pública de Marketplace.
- Lista conversaciones principales locales de Codex, muestra los turnos en curso y permite abrir, renombrar o marcar un chat como acabado.

