# BeeCode

BeeCode ejecuta Claude Code, Codex, Pi, OpenCode y ZCode mediante sus propios programas y se comunica con los demás agentes mediante el [Agent Client Protocol](https://agentclientprotocol.com), así que todos reciben la misma interfaz estructurada. Veintiuno vienen integrados, y BeeCode instala, fija la versión y actualiza la mayoría de ellos por ti.

BeeCode también admite [MiniMax Code](../agents/minimax-code.md), la gestión de paquetes de habilidades de [ZCode](../agents/zcode.md) y la importación por lotes de habilidades.

[Descargar BeeCode](https://github.com/EvanZheng11/beecode/releases/latest) · [Instalar el servidor](https://github.com/EvanZheng11/beecode/blob/main/install.sh)

**Cliente móvil de Codeg** — instala la [app de iOS](https://apps.apple.com/app/codeg-client/id6785199071) o el [APK de Android](https://github.com/spacering-net/codeg/releases?q=mobile-v2&expanded=true) y apúntala al **Servicio Web** de tu app de escritorio o a tu propio `codeg-server`: URL, token y listo. Los pasos de vinculación están en [Apps móviles](https://docs.codeg.app/getting-started/installation#mobile-apps).

BeeCode es un espacio de trabajo para programar con agentes como Claude Code, Codex CLI, OpenCode, Gemini CLI y Pi.

Permite importar, buscar y continuar conversaciones, revisar llamadas a herramientas y diferencias de código, y organizar tareas en worktrees de Git independientes. Incluye editor, terminal, navegador y lienzo, además de ajustes para modelos, servicios MCP y habilidades.

[Asistentes personales](https://docs.codeg.app/guide/assistants): Asistentes con su propia personalidad y memoria. Chatea con ellos o menciónalos con `@` en cualquier conversación; reparten trabajo y lo siguen hasta el PR.

[Extensiones](https://docs.codeg.app/guide/extensions): Añade paneles, comandos, temas y hooks a BeeCode, o da nuevas herramientas a los agentes. Instálalas desde el centro de extensiones, npm o GitHub.

Funciona como aplicación de escritorio en macOS, Windows y Linux, o como servidor independiente y en Docker. Abre un proyecto, configura el agente con tu cuenta o clave API y empieza una conversación. Las funciones que necesitan permisos del sistema dependen de la plataforma.

Gracias a los autores y colaboradores del proyecto original y a quienes mantienen las dependencias de código abierto.

Este proyecto deriva de: https://github.com/spacering-net/codeg
