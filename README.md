# Deezer para Ciacco

Sidecar comunitario, no oficial y fuera del catálogo incluido de Ciacco. Permite
buscar, explorar, reproducir y descargar desde Deezer con una cuenta propia. No
es un acuerdo con Deezer ni usa Widevine: el transporte web de Deezer llega como
`BF_CBC_STRIPE` y el plugin lo descifra al vuelo.

## Estado

- Runtime: Node.js 20 o superior, sólo biblioteca estándar. El cifrado Blowfish
  está vendorizado para que el plugin no necesite `npm install` al ejecutarse.
- Interfaz: implementa el contrato HTTP `/v1/*` de Ciacco con `health`, `home`,
  `search`, `stream`, `download`, `lyrics`, importaciones y estado de cuenta.
- Audio: proxy loopback con `Range`/`206`; el seek se alinea a los bloques de
  2048 bytes del cifrado. La calidad real se devuelve en `mime` y `bitrate`.
- Código y dependencia vendorizada: MIT. La licencia del plugin no cambia los
  términos de Deezer ni los derechos sobre las grabaciones.

## Arranque

Desde esta carpeta:

```powershell
npm run check
npm test
npm start
```

`npm start` usa `bf-cbc` nativo cuando el OpenSSL de Node lo expone; si no está
disponible, cae al Blowfish vendorizado.
El servidor queda en `http://127.0.0.1:7397` y escribe su credencial de sidecar
en `%APPDATA%\Ciacco\plugins\deezer\sidecar.json` (o en el directorio
equivalente de XDG/Linux/macOS). `CIACCO_PLUGIN_TOKEN_DIR` permite alinearlo
con un perfil alternativo de Ciacco. No imprime el ARL ni la credencial.

En Ciacco:

1. Instala esta carpeta como plugin local desde **Fuentes → Avanzado**. El
   manifiesto lo instala apagado; el sidecar debe quedar ejecutándose en su
   propia terminal porque este ejemplo local no declara artefactos remotos
   gestionados.
2. Pulsa **Conectar cuenta**. El sidecar abre una ventana temporal de Brave
   (o Edge/Chrome si Brave no está) con un perfil aislado; inicia sesión en
   Deezer y, al terminar, el sidecar captura la cookie `arl` mediante el
   protocolo de desarrollo local y la guarda como secreto. La ventana se cierra
   y el perfil temporal se borra.
3. La búsqueda, Inicio y los detalles funcionan sin cuenta. Para reproducir o
   descargar hace falta la cuenta: gratuita para MP3 128, plan con HQ para MP3
   320 y plan lossless/Premium para FLAC. Si el navegador no se abre, el campo
   avanzado **ARL de Deezer** acepta el valor manual o `DEEZER_ARL`.
4. Vuelve a activar el plugin después de conectar. El ARL manual también se
   puede guardar con `scripts/configure.mjs`.

El `token` configurado en Ciacco es el ARL de Deezer. Ciacco lo envía sólo al
sidecar de loopback; el sidecar no lo registra ni lo devuelve en respuestas.
Si el campo está vacío, Ciacco usa la credencial generada para el sidecar y el
ARL se toma del navegador capturado, `DEEZER_ARL` o `config.json`.

Para guardar el ARL en disco sin dejarlo en el historial:

```powershell
$env:DEEZER_ARL | node scripts/configure.mjs --stdin
```

## Contrato y decisiones

- `GET /v1/health` devuelve `ok` con una cuenta válida y `degraded` en modo
  invitado o si Deezer no responde.
- `resolveStream` devuelve una URL local temporal, con un secreto por emisión
  que Ciacco reenvía como `Authorization` al pedir audio.
- Los metadatos públicos usan `api.deezer.com`. La sesión, el token de licencia
  y las importaciones usan `www.deezer.com/ajax/gw-light.php`; el audio usa
  `media.deezer.com/v1/get_url`.
- Formatos: `MP3_128`, `MP3_320` y `FLAC`, con caída a la calidad inferior si
  la cuenta o la región no autorizan la solicitada. No se ofrece `MP4_RA*`
  (audio 360).
- Las URLs caducadas del CDN se vuelven a resolver una vez antes de fallar.
- Un ARL inválido no se guarda en logs ni se incluye en un mensaje de error.

## Referencias públicas revisadas

- [bambanah/deemix](https://github.com/bambanah/deemix) (GPL-3.0, activo):
  referencia del flujo actual ARL + `media.deezer.com/v1/get_url` +
  `BF_CBC_STRIPE`, con el patrón de 2048 bytes cifrados cada 6144.
- [kmille/deezer-downloader](https://github.com/kmille/deezer-downloader)
  (MIT, activo): implementación compacta del mismo flujo y de la derivación de
  la clave por `MD5(track_id)`; útil como contraste independiente.
- [music-assistant/deezer-python-gql](https://github.com/music-assistant/deezer-python-gql)
  (Apache-2.0): alternativa comunitaria basada en la interfaz GraphQL/Pipe;
  no se usa aquí porque el flujo ARL + `get_url` ya cubre el contrato de
  Ciacco con menos superficie.

No se copió código GPL de Deemix. El único código de terceros vendorizado es
`egoroof-blowfish` 4.0.3, MIT; su licencia está en
`src/vendor/EGOROOF_BLOWFISH_LICENSE.md`.

## Límites y avisos

- Es un conector no oficial: Deezer puede cambiar endpoints, cookies o límites
  sin avisar. No se garantiza disponibilidad geográfica ni derechos de cada
  grabación.
- Para reproducir o descargar hace falta una cuenta Deezer. La cuenta gratuita
  sirve para MP3 128 completo; MP3 320 requiere un plan con HQ y FLAC requiere
  un plan lossless (Premium/HiFi o equivalente según el país). El plugin devuelve
  la calidad efectiva en vez de etiquetar como lossless algo que no lo es.
- Las importaciones de playlists, Me gusta y artistas seguidos usan endpoints
  internos de la sesión web y están cubiertas por pruebas de contrato, no por
  una cuenta real en este cambio.
- Para uso personal, respeta los términos de Deezer y los derechos de las obras.
  No publiques tu ARL ni presentes el plugin como una integración oficial.
- Pruebas sin credenciales:

```powershell
npm run check
npm test
node --openssl-legacy-provider --test
```

La verificación con audio real requiere un ARL propio; sin él se validan la
búsqueda pública, el cifrado/descifrado sintético, el proxy con `Range` y la
renovación de URLs, pero no la autorización de una pista concreta.
