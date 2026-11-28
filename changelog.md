# Changelog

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

