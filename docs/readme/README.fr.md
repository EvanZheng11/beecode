# BeeCode

BeeCode exécute Claude Code, Codex, Pi, OpenCode et ZCode via leurs propres programmes et communique avec tous les autres agents via l'[Agent Client Protocol](https://agentclientprotocol.com) : chacun bénéficie ainsi de la même interface structurée. Vingt et un sont intégrés, et BeeCode installe, épingle et met à jour la plupart d'entre eux pour vous.

BeeCode prend aussi en charge [MiniMax Code](../agents/minimax-code.md), la gestion des compétences de [ZCode](../agents/zcode.md) et leur importation par lots.

[Télécharger BeeCode](https://github.com/EvanZheng11/beecode/releases/latest) · [Installer le serveur](https://github.com/EvanZheng11/beecode/blob/main/install.sh)

**Client mobile de Codeg** — installez l'[app iOS](https://apps.apple.com/app/codeg-client/id6785199071) ou l'[APK Android](https://github.com/spacering-net/codeg/releases?q=mobile-v2&expanded=true), puis pointez-la vers le **Service Web** de votre application de bureau ou vers votre propre `codeg-server` : URL, jeton, c'est prêt. Les étapes d'appairage sont dans [Applications mobiles](https://docs.codeg.app/getting-started/installation#mobile-apps).

BeeCode est un espace de travail pour coder avec plusieurs agents, dont Claude Code, Codex CLI, OpenCode, Gemini CLI et Pi.

Vous pouvez importer, rechercher et reprendre des conversations, examiner les appels d’outils et les différences de code, puis répartir les tâches dans des worktrees Git séparés. L’espace comprend un éditeur, un terminal, un navigateur et un canevas, ainsi que la gestion des modèles, des services MCP et des compétences.

[Assistants personnels](https://docs.codeg.app/guide/assistants): Des assistants avec leur propre persona et leur mémoire. Discutez avec eux ou mentionnez-les avec `@` dans n'importe quelle conversation ; ils distribuent le travail et le suivent jusqu'à la PR.

[Extensions](https://docs.codeg.app/guide/extensions): Ajoutez à BeeCode des panneaux, des commandes, des thèmes et des hooks, ou donnez de nouveaux outils aux agents. À installer depuis le centre d'extensions, npm ou GitHub.

BeeCode fonctionne sur macOS, Windows et Linux, ou en serveur autonome et avec Docker. Ouvrez un projet, configurez le compte ou la clé API de votre agent et commencez une conversation. Les fonctions nécessitant des permissions système dépendent de la plateforme.

Merci aux auteurs et contributeurs du projet d’origine ainsi qu’aux personnes qui maintiennent les dépendances libres.

Ce projet est dérivé de : https://github.com/spacering-net/codeg
