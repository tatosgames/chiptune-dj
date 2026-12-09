# Verifica della libreria di Chiptune DJ

Verifica del 9 dicembre 2026.

| Ambito | Verifica | Esito |
| --- | --- | --- |
| Catalogo incluso | File, dimensioni, checksum e dipendenze dei 226 record | 194 brani con file audio, tutti con PCM udibile. I 2 file di accompagnamento risultano presenti e coerenti. La raccolta `set` è vuota. |
| Chipdisk 4 | 32 record con crediti e link ai moduli originali | Esclusi da **Tracks**, dove prima comparivano disabilitati. Record, crediti e riferimenti originali restano nel catalogo. I preferiti salvati vengono conservati. |
| Archivio Chiptune.app | Metadati di 602.039 percorsi e 573.242 ID distinti nello snapshot locale `5878e9594d5649af65b8f7db` | 658 percorsi dichiarano oltre 8 MiB e 5 dichiarano zero byte. Questi 663 percorsi vengono esclusi quando il client o il Worker leggono la dimensione. Una traccia con un percorso alternativo valido resta disponibile. |
| Campione online | 12 richieste mirate alla versione pubblicata `2afadcf` con snapshot `85a85debb5ebb689d91a5c4f` | Il Worker ha restituito audio con firma valida in 9 casi. I tre errori sono descritti sotto. |

Dei 658 percorsi oltre limite, 411 sono IT, 231 XM, 10 VGZ e 6 VGM. I 5 percorsi vuoti condividono l’ID `1B2M2Y8A`. L’audit dei metadati ha trovato formati e sorgenti ammessi per tutti i percorsi dello snapshot. Dopo il filtro sulle dimensioni restano 601.376 percorsi e 572.592 ID distinti nello snapshot esaminato. Questi numeri misurano l’idoneità dei metadati, mentre il campione online misura il download effettivo.

## Errori riprodotti

- **mother.ftm** (`XAcxct4T`). Il file originale si chiama `mother.ftm.nsf` ed è un NSF da 7.905 byte. L’elenco della sua cartella conteneva 1.129.845 byte e il Worker rispondeva 413 alla ricerca del brano. Il limite dell’elenco è stato portato da 1 a 4 MiB. Con la risposta reale della sorgente, il Worker corretto restituisce 200 sia al lookup sia al download. Il decoder GME ha prodotto PCM udibile. [Scheda Chiptune.app](https://chiptune.app/?play=XAcxct4T)
- **MUS00000** (`1B2M2Y8A`). La sorgente ha restituito 200 con zero byte e il Worker ha respinto il file come audio non valido. La dimensione zero ora esclude la voce prima del download. [Scheda Chiptune.app](https://chiptune.app/?play=1B2M2Y8A)
- **Final Take Off** (`npbOUaO9`). Il Worker ha emesso un ticket, poi ha risposto 413 al download del VGZ da circa 9,7 MB. I file sopra il limite di 8 MiB vengono esclusi quando la sorgente dichiara la dimensione. I file di dimensione sconosciuta passano ancora attraverso la validazione del download. [Scheda Chiptune.app](https://chiptune.app/?play=npbOUaO9)

Le correzioni sono state provate in locale. I conteggi e l’impaginazione dell’indice pubblicato descrivono ancora i record originali. Il filtro nasconde le voci escluse quando carica una pagina. Per questo una pagina può mostrare meno di 48 risultati. Le code già salvate possono ancora contenere riferimenti precedenti, che il Worker verifica al momento dell’accesso. I file originali e le voci di catalogo sono conservati. Il campione online ha verificato il trasporto e la validazione del formato, con prova di decodifica separata per il brano dello screenshot.

## Brani sotto i 20 secondi

I decoder dell’app hanno verificato tutti i 194 file audio inclusi. Il catalogo riporta una durata attendibile per 182 file. Per gli altri 12, nove usano una durata predefinita del decoder GME e tre file SID hanno una durata indeterminata. Sono emersi quattro brani sotto i 20 secondi.

| Brano | Durata |
| --- | ---: |
| Doom – Intro | 6,737 s |
| Sonic the Hedgehog – Title Theme | 8,766 s |
| Mario Kart: Super Circuit – Intro | 11,993 s |
| Mario Kart: Super Circuit – Night Intro | 12,053 s |

I brani con durata nota inferiore a 20 secondi sono esclusi da Tracks, Favorites, Browse, Magic Mix e coda. I preferiti salvati, i record e i file originali sono conservati. I brani da 20 secondi esatti restano disponibili.

Nessuno dei 602.039 percorsi dello snapshot online esaminato dichiara una durata. Se un decoder identifica un file con un solo brano sotto soglia durante un’anteprima, un precaricamento del player o una riproduzione, l’app salva l’esito sul dispositivo e lo esclude dalle selezioni successive. Una prima anteprima o riproduzione manuale può iniziare prima che l’app conosca la durata. Per i file con più sottotracce, la durata di una singola sottotraccia non basta a classificare il file.
