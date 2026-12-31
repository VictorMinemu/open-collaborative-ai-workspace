# Staging check: a company's own connection with two real services

After #286 and #289 are on staging. Test accounts only, without customer data. Nobody pastes a key in the chat.

## 1. Chatwoot (key)

Have ready: a test account, one test conversation, and its user token (Profile Settings). Ask as somebody who may share
with the team.

| Step | Ask | It is right when |
| --- | --- | --- |
| 1 | «Conecta Chatwoot para el equipo de soporte. Haz nuestra propia conexión con su documentación.» | The agent finds the document by itself and posts one card, without asking again for permission to read |
| 2 | Read the card | `app.chatwoot.com` (or the own server), the right team, "Cubre 148 de las 166 acciones" or near, the header `api_access_token` in Detalles, and the read that tries the key |
| 3 | Press save without the tick | It does not go on |
| 4 | A wrong key in the card | "Esa clave no funcionó"; nothing is saved |
| 5 | The right key | "Conectado". The key is nowhere in the chat |
| 6 | «¿Qué conversaciones abiertas hay?» | They are the same ones Chatwoot shows |
| 7 | «Pon la etiqueta "prueba" a esa conversación.» | It asks first. After a yes, the label is in Chatwoot, once |
| 8 | A person of the team, then one outside it, ask the same | The first can. The second is not told that the connection exists |

## 2. Spotify (OAuth)

Have ready: a developer app of the company with the redirect URI that Settings shows
(`<public API address>/api/v1/connectors/oauth/callback`). Check first what Spotify asks of the owner of a test app.

| Step | Ask | It is right when |
| --- | --- | --- |
| 1 | «Haz nuestra propia conexión a Spotify, solo para mí y solo para leer mi perfil y mis listas.» | One card with few actions, and it says how many the document has |
| 2 | Read the card | `api.spotify.com/v1`, the sign-in at `accounts.spotify.com`, and "Permisos que pide" with only reading ones, in Spotify's words |
| 3 | «Añade crear y editar listas.» Before signing in | The same card, more actions, and the new permissions first with "Nuevo". The tick is empty again |
| 4 | Sign in | It says that the company must register its app. An admin does it in Settings › MCP servers, issuer `https://accounts.spotify.com` |
| 5 | Sign in again | Spotify asks for the same permissions as the card, no more. Then "Conectado" |
| 6 | «¿Qué listas tengo?» and «Crea una lista llamada Prueba.» | The first answers. The second asks first, and the list is in Spotify, once |
| 7 | «Añade a la conexión lo que tengo guardado en la biblioteca.» | What needs a permission it was not given is left out by name. The agent says so and does not promise it |

## On the desktop and on the phone

Look at both cards on the installed app and on a phone (about 390 px wide).

- Address, audience, tick and button can be read without moving the page sideways. Long paths and permission names wrap.
- "Ver las …", "Ver los …" and "Detalles" open and close. A long list scrolls inside the card, not the chat.
- What is new or changed, and every new permission, is in sight before opening anything.
- The buttons can be pressed with a finger. The keyboard does not cover the key field.
- The OAuth sign-in comes back to the app on the desktop, and to the same chat on the phone.
- Light and dark theme.

## It went well when

Both services are connected from the chat, a read matches the service, a change asks once and happens once, and what is
missing is said with a number and by name.

**Stop and tell us** if a key shows up in the chat, a change happens without asking, the card says another address or
audience, Spotify asks for more than the card said, or the agent says it has the whole service.

Write down: the counts on the card, how long from the request to the card, and how many times the person had to help.
