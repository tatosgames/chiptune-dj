# AGENTS.md

## Progetto

Lucatronico Chiptune DJ è un prototipo web mobile-first per riprodurre e mixare moduli tracker, MIDI e musica da console. Usa TypeScript strict, Vite, DOM nativo, Web Audio e IndexedDB. La build è una PWA con supporto offline dopo il primo caricamento. Usa `README.md` per avvio, controlli e formati supportati, `NOTES.md` per lo stato del prototipo e `LICENSES.md` per le licenze.

## Dove intervenire

- `src/main.ts` collega libreria, player, mixer e vista. Gestisce il gesto utente che sblocca l'audio, Media Session e l'oggetto `window.__dj` disponibile con `?debug`.
- `src/dj/player.ts` è il punto di controllo di playlist, deck attivo, mute/solo e Auto DJ. Usa l'interfaccia `MixerPort` per mantenere la logica verificabile senza browser. La matematica del tempo e del crossfade è in `src/dj/tempo.ts`.
- `src/audio/mixer.ts` possiede l'AudioContext e il grafo audio. `src/audio/protocol.ts` definisce i messaggi tipizzati tra il thread principale e `src/audio/dj-worklet.ts`.
- `src/audio/dj-worklet.ts` renderizza entrambi i deck nello stesso AudioWorklet, con un'istanza WASM per deck e un'uscita stereo ciascuno. `src/audio/xmp-engine.ts` e `src/audio/wasi-shim.ts` collegano TypeScript al motore compilato da `native/xmp_glue.c`.
- `src/audio/console-engine.ts` esegue i decoder console WASM caricati su richiesta. I deck console usano la posizione temporale e il crossfade senza beat matching. Livello e nota per canale vengono da `dj_meters` (Game Music Emu modificato con `gme_voice_meter`, patch in `native/gme-voice-meter.patch`, sorgente completo in `public/console/gme-source.tar.gz`: se cambi il sorgente aggiorna patch, archivio e avviso). Il loop dei deck console è `src/audio/time-loop.ts`: registra il primo giro dal motore e poi lo ripete dalla memoria, con dissolvenze di 256 frame alla giuntura e all'uscita; la durata viene dal BPM del brano o da `BeatTracker`. I file accessori (librerie `_lib` di MiniUSF/MiniGSF, banco PDX degli MDX) passano da `resolveCompanions` in `src/library/psf-companions.ts`: per i brani online li scarica la rotta `/companion` del Worker dalla cartella del brano, e l'importazione li salva insieme al brano. Il decoder MDX è `public/console/mdx.wasm` (mdxmini, GPL-2.0, `native/mdx-build.sh`); il decoder V2M è `public/console/v2m.wasm` (sorgenti di webV2M, Artistic-2.0, `native/v2m-build.sh`).
- `src/library/library.ts` unisce la scaletta di `public/set/index.json` ai file locali salvati in IndexedDB. `src/ui/view.ts` e `src/style.css` gestiscono la vista e lo stile.
- `vite.config.ts` configura il percorso base relativo, il bundle del worklet e la cache della PWA. Risolvi gli URL degli asset con `import.meta.env.BASE_URL` come nel codice esistente.

## Comportamenti da preservare

- Nel worklet, controlla i confini ogni 32 frame. Applica salti e loop all'ultimo tick del segmento e avvia il deck in attesa quando viene rilevato il nuovo confine. Mantieni questa temporizzazione nel worklet.
- Distingui la posizione nella sequenza degli ordini dal numero del pattern. Per il beat matching usa la frequenza effettiva delle righe, basata su BPM, speed e fattore di tempo. Il BPM mostrato assume quattro righe per beat.
- Auto DJ precarica sul deck inattivo e usa il crossfade a potenza costante. Verifica sia la corrispondenza del tempo (anche a metà o al doppio) sia il crossfade senza correzione oltre la soglia configurata in `DEFAULT_AUTODJ`. Se tocchi le transizioni, verifica lo scambio dei deck, il ritorno al tempo originale e l'annullamento del mix quando si seleziona un brano. Il punto di uscita e la durata del mix vengono da `src/dj/analysis.ts` (analisi di pattern o battute MIDI al caricamento, `meta.analysis`): il mix parte all'outro di A, B entra dal suo intro, il crossfade dura la sezione più corta e, se l'outro di A è più corto, il suo ultimo pattern musicale si ripete in loop. Senza analisi resta la regola fissa `exitPatterns`. Il volume tra brani si uguaglia con `src/audio/loudness.ts`: il worklet misura il deck fermo renderizzandolo in anticipo (due finestre da 10 s al 35% e 65%, poi `restart()`), oppure dal vivo a 30 e 60 s; il player applica il guadagno sul nodo `trim` del mixer e memorizza la misura per brano.
- Mantieni il precedente stato di mute quando si esce dal solo. Per le modifiche alla libreria, verifica che i file già importati restino accessibili dopo il riavvio della pagina.
- Per i controlli touch usa la struttura DOM e gli stili esistenti. Preferisci simboli e stati visivi, con nomi accessibili per i pulsanti a icona. Usa l’inglese per i testi e le etichette accessibili dell’interfaccia.

- Gli errori passano tutti da `reportError` (`src/error-center.ts`) con un `AppError` di `src/errors.ts`: codice stabile, messaggio breve in inglese per l'interfaccia, dettagli tecnici per la console. Nel worklet crea un `ErrorInfo` con `toErrorInfo` e invialo nell'evento `error`. Non usare `console.error` diretto o messaggi in italiano per gli errori.

## Comandi e verifica

- `npm ci` installa le dipendenze dal lockfile. `npm run dev` avvia Vite (porta predefinita 5173).
- `npm test` esegue Vitest in Node. `tests/tempo.test.ts` copre i calcoli, `tests/player.test.ts` usa un mixer simulato e `tests/engine.test.ts` carica il WASM reale e un modulo MOD sintetico.
- `npm run build` verifica i tipi e genera `dist/`. `npm run preview` serve la build. Per modifiche a worklet, interfaccia o PWA, verifica i flussi interessati in un browser su localhost o HTTPS. Per una prova da telefono usa HTTPS. L'avvio audio richiede un gesto utente.
- Per modifiche al motore nativo, mantieni allineati gli export `dj_*` e il layout di `dj_info` in C, nel binding TypeScript e nel worklet. Rigenera `public/xmp.wasm` con `npm run build:wasm` da un ambiente con Bash, Python 3, wasi-sdk 25 e sorgenti libxmp 4.7.4. Imposta `WASI_SDK` e `LIBXMP` come indicato in `README.md`, poi riesegui i test del motore. La build web usa il WASM già presente.
- La produzione usa Cloudflare Workers dal file `wrangler.jsonc` alla radice. GitHub Actions esegue solo i controlli. Il titolare ha autorizzato per questo deploy i brani interni o concessi in licenza in `public/song/` e `public/set/`. La compilazione li copia in `dist/` senza controlli di licenza né richieste di rete. Aggiorna i manifest quando aggiungi file. `local-demo/` resta riservata ai file di prova locali.
