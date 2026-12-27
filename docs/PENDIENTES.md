# Pendientes

Cosas detectadas en la auditoría que se dejan para más adelante, agrupadas por cuándo tocarlas.

## Admin de usuarios

- La página `/user` se ve bien en escritorio, pero en ventanas estrechas la tabla se descoloca
  (cabeceras apiladas y la foto de perfil a tamaño completo). Falta hacerla responsive.

## Email de bienvenida (SendGrid): configurarlo

El código ya está (`backend/src/services/sendgrid.js`): al registrarse se envía un email en español
(HTML + texto) sin hacer esperar ni romper el registro. Hoy no hay nada en el `.env` del backend,
así que no se envía (lo dice una vez en el log). Para activarlo:

- Crear en SendGrid una API key con permiso "Mail Send" y ponerla en `SENDGRID_API_KEY`
  (empieza por `SG.`).
- Verificar en SendGrid la dirección remitente (Single Sender Verification, o el dominio) y ponerla
  en `EMAIL`.
- Opcional: `SENDGRID_WELCOME_TEMPLATE_ID` (`d-...`) para usar una plantilla dinámica de SendGrid
  en vez del email del código; recibe la variable `{{userName}}`.
- Reiniciar el backend, y en producción poner las mismas variables en el servidor.

## Amigos

Hecho: solicitudes por nombre de usuario (enviar, aceptar, rechazar, cancelar), lista real de
amigos, eliminar amigos, avisos en tiempo real solo al destinatario y desafíos a duelo solo entre
amigos (con lista de desafíos pendientes y opción de rechazarlos), e intercambio de cartas
repetidas entre amigos (proponer, aceptar, rechazar, cancelar). Queda:

- Los desafíos a duelo viven en memoria: un reinicio del servidor los borra (igual que las
  partidas).

## Noticias

Hecho: campana con noticias sin leer y página `/news` (noticias, cambios de balance, eventos,
mantenimiento). Solo los administradores publican, editan y borran, desde la misma página (al
editar se mantiene la fecha de publicación y se muestra la de edición).

## Mercado

- **Brillo (foil):** se implementará más adelante. Hoy la colección no distingue copias con brillo,
  así que el Mercado no lo pide. Para hacerlo hará falta:
  - Guardar el brillo de cada copia en la colección (por ejemplo, las cantidades por tipo: normal,
    superRara, secreta, collector, que eran los valores del esquema antiguo).
  - Decidir cómo se obtienen las copias con brillo (cofres, mazos de estructura…).
  - Que el Mercado venda y compre por carta y brillo, y mostrarlo en la carta.

## Tienda

- **Cómo se consiguen monedas y gemas:** se empieza con 1000 monedas y 0 gemas. Los duelos ya dan
  recompensa (`duelRewards` en `game_rules_final.json`: contra el bot 50 monedas al ganar y nada al
  perder, para que no se pueda farmear; contra otro jugador 100 monedas y 2 gemas al ganar y 25 al perder; nada si te rindes o si
  la partida acaba antes del turno 3). Falta: los packs de gemas con euros (sin pasarela de pago),
  y quizá un límite diario o un bonus por la primera victoria del día.
- **Cofres SBE, PAO y NdM:** ya dan sus cartas (30 de SBE, 30 de PAO y 30 de NdM). Después de
  cambiar cartas o efectos hay que volver a cargar la semilla (`node src/data/seed/seedCardsAndEffects.js`
  en backend/) para que el servidor los vea. Esa carga también da a Admin1 las cartas
  que le falten, con el máximo de copias de su rareza, y completa hasta ese máximo las de las
  ediciones visibles (`services/fullCollection.js`).
- **Nacimiento de la Magia, por revisar:**
  - Duérgar ya no está en la lista de NdM: está apartado en cards_parked.json.
  - Sunna invoca la Armadura de su Mazo-C sin materiales (el texto dice «invoca», no «compila»).
  - Anciana de los libros destruye la carta con más Atk de todo el Campo, ella incluida si es la
    más fuerte (es lo que dice el texto).
- **Tiempo Primitivo:**
  - Usa como imagen temporal la ilustración de Licántropo Alfa; falta su imagen propia.
  - Cuesta 400 gemas, cuando la relación de los cofres (100 monedas = 10 gemas) daría 40. Por
    decidir.
- **Ediciones Especiales:** el filtro ya existe, pero muestra "¡Próximamente!" porque sus dos
  productos (Ganancia y Honor y Edición Especial: Tokens) siguen ocultos hasta tener imagen
  propia (la tienda esconde los que usan la imagen provisional).
  - Ganancia y Honor lleva una tabla de premios provisional (2 comunes, 2 épicas y 1 épica con un
    10% de ser legendaria): su expansión no tiene raras. Revisarla al ponerle imagen.

## Ediciones

Los nombres y el orden de las ediciones están en `backend/src/data/seed/expansions_final.json`
(colección `expansions`, la carga `seedCardsAndEffects.js` y se leen con `GET /card/expansions`).
Las cartas y los productos de la tienda solo guardan el código (`AdB`); el producto de cada
edición toma su nombre de ahí y la semilla de la tienda lo busca por código, así que renombrar una
edición es cambiar una línea y volver a cargar las dos semillas. Queda:

- **Los códigos ya no casan con algunos nombres** (`AdB` = Majestuosidad de Bestias, `IdL` =
  Llegada de Leyendas, `CdG` = Rugido de la Horda, `DsF` = Descomposición Eterna, `CE` = Colmena
  Infinita, `EET` = Edición Especial: Tokens). El código se ve en la carta. Cambiarlos es tocar
  `cards_final.json`, la tienda y los nombres de los tests (`adbCards.test.js`…); las colecciones
  de los usuarios no se ven afectadas (guardan el id de la carta).
- **Descenso al Inframundo (DAI, cartas 91-120):** su cofre usa la imagen de Rugido de la Horda
  (`ChestCdG.png`) hasta que tenga la suya, y Contenedor sospechoso (97) sigue con su imagen antigua (el prompt nuevo
  está en `PROMPTS_IMAGENES.md`). Cómo se han leído los textos que admitían dudas:
  - Señora del Gremio: cuentan las búsquedas, las excavaciones, los robos por efecto y las cartas
    quitadas de la Mano; no las que "vuelven" a la Mano. Es opcional, y decir que no, no gasta el uso.
  - Ladrón de Tumbas cuenta como "Matón" en todas partes: Campo, Mano, Mazo y Cementerio.
  - Acechador Invisible: el máximo de 6 es de su propio Atk; lo que dan los Equipos va aparte.
  - Mimeto no puede elegir Reinos ni monstruos equipados; el Soporte que vuelve a voltearse paga
    otra vez su coste.
  - Cortabolsas y Señora del Gremio: la carta robada va al Cementerio de su dueño al usarse.
- **Esperanza del Caos (EDC, código `EdC`, cartas 121-150):** su cofre usa la imagen genérica
  `Chest.png`. Caballo de Paja está aparcada y Sacrificio memorable pasa a `CE` (374), porque el mazo
  de estructura de esa edición trae 2 copias. Cómo se han leído los textos que admitían dudas:
  - "Gana VP" no tiene tope y "recupera VP" sí (los VP iniciales): Herida Sangrante, Drácula y Noche
    Eterna ahora dicen "gana".
  - "Carta Inmortal" es la de raza Inmortal: no cuenta Soportes ni Murciélago (Bestia Alada).
  - "Una vez por Match" (Strigoi Desenterrado, Héroe Fénix) es por jugador y nombre de carta, no por copia.
    Decir que no a Strigoi no gasta el uso.
  - Cáliz de Sangre: "no se pueden usar los 2 efectos en el mismo turno" se mira por copia.
  - Festín de Medianoche: enviar el Murciélago es parte del coste (además de 1 Píxel) y no cuenta
    como sacrificio.
  - **Falta:** Héroe Frío Polar dice "una carta en el Campo", pero solo congela monstruos: los estados
    (Congelado, Veneno…) no existen para los Soportes. Haría falta esa mecánica.
- **Sombras del Bosque Encantado (SBE, cartas 151-180):** Elección de Vida está aparcada, y las cartas
  de Insecto que estaban en `CE` son ahora de SBE. Cómo se han leído los textos que admitían dudas:
  - Nuberu puede traer a otro Nuberu (no a sí mismo) y no tiene límite por turno: así lo decidió
    Edgar (26-12-2026). Dos Nuberu se reviven uno a otro cada vez, pero paso a paso: no cuelga.
  - "Si Hada del Bosque Oscuro está en el Campo" cuenta la de cualquiera de los dos; Xana dice "tu Campo".
  - El poder de las plantas: nivel ÷ 2 se redondea hacia abajo.
  - Espora Venenosa: los 2 VP los pierde el dueño de la carta, aunque la controle el rival.
  - Ankheg: la zona intoxicada (de Monstruo o de Soporte, de cualquiera) no se puede usar mientras
    Ankheg siga boca arriba en el Campo. **Falta:** que el tablero la pinte.
- **Ediciones visibles:** solo se ven MDB, LDL, RDLH, DAI, EDC y SBE. Para mostrar otra, `visible: true`
  en `expansions_final.json` y volver a cargar la semilla. Ocultar no borra nada: sus cartas siguen en
  las colecciones y en los mazos. Los cofres y mazos de estructura de las ocultas no se listan ni
  se venden.
- **Lamprea del Bosque Oscuro (SBE, 157):** ocupa el sitio de Renovación de Vida, eliminada.
  Su familia, raza, atributo, Atk, Vida, Nivel y efecto son provisionales: falta que Edgar los confirme.
- **Cartas en varias ediciones** (p. ej. `"expansion": ["LS", "PAO"]`): se hará cuando Edgar pase el
  nuevo Excel de cartas. Hoy `expansion` es un texto. Hará falta: pasarlo a lista en
  `Schema/card.js` (Mongoose convierte `"PAO"` en `["PAO"]`, así que las cartas de un solo set no
  cambian), que la semilla valide cada código de la lista, que el filtro "Edición" del creador de
  mazos acepte la carta por cualquiera de sus sets, y que la carta muestre el primer código como
  principal (con los nombres al pasar el ratón). Los cofres no cambian: `{ expansion: "PAO" }` ya
  encuentra las cartas cuya lista contiene "PAO".
- **Datos de juego que siguen escritos en el frontend** (se podrían servir desde la BD como las
  reglas, `game_rules_final.json` + `GET /rules`): los nombres de las rarezas, categorías y
  subtipos (`RARITY_LABELS`, `CATEGORY_LABELS`, `SUPPORT_SUBTYPE_LABELS` en
  `lib/utils/cardDisplay.js`) y los textos de los estados del duelo (Congelado, Veneno… en
  `Duel/DuelInfo.jsx`), que son textos del juego y lo más útil de pasar. Los iconos y colores de
  los atributos (`cardDisplay.js`) y las categorías de la tienda (`storeConstants.js`) son de
  presentación y pueden quedarse en el código.

## IA del bot

Fase 1 hecha (`backend/src/game/bot/`): el bot prueba cada jugada en una copia de la partida (sin
ver tu mano, tu Mazo ni tus cartas boca abajo), puntúa el tablero resultante y juega la mejor. Lo
que valora está en `bot/weights.js`; no conoce cartas por nombre, así que los cambios de balance
no le afectan. Siguientes fases:

- **Fase 2 – Guardar cada partida:** al terminar un duelo, guardar en MongoDB los mazos, las
  jugadas, un resumen del tablero por turno y quién ganó (hoy las partidas solo viven en memoria).
- **Fase 3 – Aprender de esos datos:** ajustar los pesos de `weights.js` con las partidas
  guardadas (por ejemplo, un modelo que estime la probabilidad de ganar), y enfrentar bots entre sí
  para generar partidas de entrenamiento.
- **Fase 4 – Búsqueda más profunda (opcional):** MCTS (simular partidas hasta el final para cada
  jugada candidata) y niveles de dificultad según cuánto piensa.
- **Planificación del turno (hecha, 2026-12-27, `bot/plan.js`):** prueba secuencias de hasta 4 jugadas
  por fase más los ataques posteriores, compara las 4 mejores con varias suposiciones de las cartas
  ocultas y sigue el plan mientras no aparezca algo mejor. Ganó 124 de 199 duelos al bot anterior.
  Lo que piensa se ajusta en `weights.js` (`plan`).
- Limitaciones actuales: supone que el rival no responde en la Pila, no simula el turno del rival
  más allá de una estimación de daño, y para compilar solo prueba una combinación de materiales.

## Antes de la beta

- **URLs fijas en el código:** el cliente ya usa `VITE_SOCKET_URL` (o el origen de
  `VITE_BACKEND_API_URL`), pero el CORS del socket solo acepta `http://localhost:3000`. Pasarlo a
  una variable de entorno.
- **Partidas en memoria:** un reinicio del servidor termina todas las partidas en curso. Para la
  beta, guardarlas en la base de datos (o en Redis) para poder recuperarlas.
- **Límite de intentos de login en memoria:** con más de un servidor habría que compartirlo
  (Redis). Detrás de un proxy (Koyeb) hay que poner `TRUST_PROXY=1` en el `.env` para que cuente
  por la IP real del cliente.
- **CORS de la API abierto a cualquier origen** (`cors()` sin opciones).
- **Mongoose 6** está desfasado (actual: 8).
- **Los tests del frontend no arrancan:** `jest.setup.js` importa
  `@testing-library/jest-dom/extend-expect`, que ya no existe en la versión instalada (ahora es
  `@testing-library/jest-dom`). La CI solo compila el frontend, así que no lo detecta.
- **12 avisos de `npm audit`** (9 moderados, 3 críticos), todos en herramientas de desarrollo,
  nada que llegue a producción: la cadena de vitest 3 (`vitest`, `@vitest/browser`,
  `@vitest/mocker`, `@vitest/coverage-v8`, `tinypool`, `test-exclude`, `glob`, `minimatch`) exige
  saltar a vitest 5; `@storybook/experimental-addon-test` no tiene versión parcheada (en Storybook 9
  pasa a ser `@storybook/addon-vitest`) y `@storybook/react-vite` + su plugin de docgen solo se
  arreglan migrando a Storybook 9; `nodemon` arrastra un `minimatch` vulnerable.
