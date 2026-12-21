# Plan: fluxul de producție al unui script (`ScriptProductionFlow`)

Stare: **Etapele 0, 1, 2 și 3 făcute** (2026-11-03, Etapa 3 la 2026-11-04). **Etapa 4** în lucru (spartă în pași pe 2026-11-17): **4.1–4.7 făcute**, urmează **4.8**.
Decis cu Andrei pe 2026-11-03. Orice abatere de la deciziile de mai jos se discută înainte de implementare.

## De ce

Azi, logica de import e împrăștiată în trei locuri:

- ruta de upload: [`routes/scripts/index.ts`](../../packages/backend/src/routes/scripts/index.ts);
- jobul de parsare: [`queue/jobs/script-parsing.ts`](../../packages/backend/src/queue/jobs/script-parsing.ts);
- salvarea: [`services/script.service.ts`](../../packages/backend/src/services/script.service.ts).

Nicăieri nu se vede fluxul întreg. Fluxul nou adaugă un pas uman (review), workspace-uri cu permisiuni și generare audio prin Azure. Vrem o arhitectură care să reflecte business-ul: un singur fișier, `ScriptProductionFlow`, ale cărui metode, prin semnăturile lor, spun povestea fluxului.

Vocile feminine românești sunt motivul pentru Azure. Nu există voci offline gratuite, iar alternativele open-source testate sunt prea lente pe CPU:

| Model           | Rezultat                                                       |
| --------------- | -------------------------------------------------------------- |
| F5-TTS Romanian | ~500× mai lent decât timpul real                               |
| Ro_FastPitch    | ~4× mai lent decât timpul real, din cauza vocoderului HiFi-GAN |

**Actualizare 2026-12-22:** există acum voci feminine offline pentru Piper, Liana și Sanda (CC BY-NC 4.0), de circa 4× mai rapide decât redarea pe 4 nuclee CPU. Azure rămâne în cod, dar e scos din `TTS_PROVIDERS`.

## Fluxul de business

1. **Coordonatorul (editorul) încarcă PDF-ul.** Urmează OCR, parsare, corecții automate și genul sugerat pentru fiecare personaj.
2. **Review:** editorul vede toate replicile, corectează textul și confirmă genul și vocea fiecărui personaj. Poate asculta o previzualizare a vocii.
3. **Submit:** editorul vede o estimare („X caractere, Y% din cota rămasă”) și confirmă. Generarea audio Azure rulează în fundal, cu progres și durată estimată.
4. **Repetiția** e posibilă oricând. Replicile fără audio Azure se citesc cu vocile offline.

## Decizii luate

**Arhitectură:**

- **Mașină de stări explicită**, nu un motor de workflow precum Temporal. Firul real al fluxului e etapa salvată în Postgres, nu o funcție care așteaptă.
- **Două tipuri de metode în `ScriptProductionFlow`.** Comenzile vin de la oameni, reacțiile `on…` vin de la joburi. Ambele salvează și răspund imediat cu noua etapă, nu cu rezultatul muncii.
- **Reacțiile salvează rezultatul jobului și schimbă etapa în aceeași tranzacție.** De exemplu, `onExtractionCompleted` scrie replicile și mută scriptul în `in_review`.

**Comportament:**

- **Reparse și ștergere permise în orice etapă.** De fiecare dată, utilizatorul vede înainte ce se pierde (replici editate, caractere de audio generate) și confirmă.
- **Reparse-ul pierde corecturile manuale de text**, cu avertisment explicit. Nu încercăm potrivirea replicilor vechi cu cele noi.
- **Audio-ul se stochează după conținut:** cheia e `hash(voiceId + text exact)`. Replicile care ies identice după reparse sau reîncărcare își păstrează audio-ul, fără cotă consumată din nou.
- **Fără editări în timpul generării.** Butonul „Oprește generarea” întoarce scriptul în review, iar replicile deja generate își păstrează audio-ul.

**Workspace-uri și roluri:**

- **Un singur editor per workspace.** Cine creează workspace-ul devine editor. Rolul se poate transfera, atomic.
- **Membrii doar citesc și repetă.** Nu schimbă voci, fiindcă o voce Azure schimbată înseamnă regenerare.
- **Permisiunile se verifică pe server**, în fiecare comandă. Aplicația doar ascunde butoanele.
- **Invitații pe e-mail**, prin portul `EmailSender` (SMTP), cu **Mailpit** în `docker-compose` pentru dezvoltare.

**Azure:**

- **O singură cheie Azure acum (globală), cu codul gândit pentru o cheie per workspace.** Portul `SpeechAccountResolver.accountFor(workspaceId)` întoarce cheia, regiunea și un `accountId`. Bugetul se numără pe `accountId`.
- **Contorul de caractere stă în backend (Postgres)**, nu în serviciul TTS. Rezervarea e atomică, iar serviciul TTS doar execută sinteza.

**Recuperare:**

- **Joburi pierdute:** un job periodic (repetitiv BullMQ) citește din baza de date scripturile blocate într-o etapă „în lucru” și le repune în coadă, cu ID de job idempotent `scriptId_runId` (BullMQ nu acceptă `:`). Fără coadă cu delay, fiindcă stă tot în Redis.

### Presupuneri (Andrei le poate respinge)

- **Bugetul lunii se termină în timpul generării:** scriptul trece în `paused_budget`. La repetiție, replicile fără audio Azure folosesc vocile offline, cu indicator vizibil.
- **Didascaliile** se citesc doar cu vocile offline.
- **Voci Azure expuse:** doar `ro-RO-AlinaNeural`, configurabil prin `TTS_AZURE_VOICES`.
- **Limită per utilizator:** nu e necesară, fiindcă doar editorul poate da submit.
- **Review-ul cu AI** e în afara acestui plan. Matricea de permisiuni îl va acoperi când îl adăugăm.

## Etapele scriptului

Definite o singură dată în `packages/shared` și înlocuiesc actualul `scriptStatusSchema` (`uploaded | parsing | parsed | failed`).

| Din                                         | Comandă sau eveniment                                    | În              |
| ------------------------------------------- | -------------------------------------------------------- | --------------- |
| —                                           | `startImport`                                            | `extracting`    |
| `extracting`                                | `onExtractionCompleted`                                  | `in_review`     |
| `extracting`                                | `onExtractionFailed` (doar după ultima încercare BullMQ) | `failed`        |
| orice etapă                                 | `reparse` (cu rezumatul pierderilor, `runId` nou)        | `extracting`    |
| `in_review`, `ready` (cu replici învechite) | `submitForSynthesis`                                     | `synthesizing`  |
| `synthesizing`                              | `onSynthesisCompleted`                                   | `ready`         |
| `synthesizing`                              | `onSynthesisPaused('budget')`                            | `paused_budget` |
| `synthesizing`, `paused_budget`             | `stopSynthesis`                                          | `in_review`     |
| `paused_budget`                             | `resumeSynthesis` (buget disponibil)                     | `synthesizing`  |
| orice etapă                                 | `delete` (cu rezumatul pierderilor)                      | rândul e șters  |

**Stare per replică**, pentru regenerarea parțială: `none | up_to_date | stale`. O editare în `ready` marchează replica `stale`, iar scriptul rămâne `ready`, cu „N replici de regenerat”. Submit-ul trimite doar replicile `none` și `stale` cu voce Azure.

**Garanții de corectitudine:**

- **Schimbări de etapă condiționate:** `UPDATE … WHERE stage = <etapa așteptată>`. Dacă nu se potrivește, comanda primește o eroare clară. Contează și cu un singur editor, care poate avea aplicația deschisă pe două dispozitive.
- **Fiecare rulare primește un `runId` salvat pe script.** Reacțiile cu alt `runId` sunt ignorate, deci un job vechi nu suprascrie un reparse nou.
- **Jobul de generare verifică etapa și `runId` înainte de fiecare apel Azure**, ca să nu consume cotă pe un script oprit sau re-extras.

## Schița `ScriptProductionFlow`

```ts
// packages/backend/src/flows/script-production-flow.ts
export class ScriptProductionFlow {
  // Comenzi
  startImport(
    actor: Actor,
    workspaceId: Id,
    file: UploadedPdf,
  ): Promise<StageChanged<'extracting'>>;
  reparse(actor: Actor, scriptId: Id): Promise<StageChanged<'extracting'>>;
  previewReparse(actor: Actor, scriptId: Id): Promise<LossSummary>;
  reviseLine(actor: Actor, scriptId: Id, lineId: Id, text: string): Promise<LineRevised>;
  confirmGender(
    actor: Actor,
    scriptId: Id,
    characterId: Id,
    gender: Gender,
  ): Promise<CharacterUpdated>;
  castVoice(
    actor: Actor,
    scriptId: Id,
    characterId: Id,
    voiceId: VoiceId,
  ): Promise<CharacterUpdated>;
  previewVoice(actor: Actor, scriptId: Id, voiceId: VoiceId): Promise<AudioRef>;
  estimateSynthesis(actor: Actor, scriptId: Id): Promise<SynthesisEstimate>;
  submitForSynthesis(actor: Actor, scriptId: Id): Promise<StageChanged<'synthesizing'>>;
  stopSynthesis(actor: Actor, scriptId: Id): Promise<StageChanged<'in_review'>>;
  resumeSynthesis(actor: Actor, scriptId: Id): Promise<StageChanged<'synthesizing'>>;
  previewDelete(actor: Actor, scriptId: Id): Promise<LossSummary>;
  delete(actor: Actor, scriptId: Id): Promise<void>;

  // Reacții (joburile „revin pe fir”)
  onExtractionCompleted(run: RunRef, result: ExtractionResult): Promise<StageChanged<'in_review'>>;
  onExtractionFailed(run: RunRef, error: ExtractionError): Promise<StageChanged<'failed'>>;
  onSynthesisProgress(run: RunRef, progress: SynthesisProgress): Promise<ProgressSaved>;
  onSynthesisCompleted(run: RunRef): Promise<StageChanged<'ready'>>;
  onSynthesisPaused(run: RunRef, reason: 'budget'): Promise<StageChanged<'paused_budget'>>;
}
```

Fiecare metodă respectă același tipar:

1. `authorize(actor, permission)`;
2. verificarea tranziției;
3. munca prin porturi;
4. schimbarea condiționată a etapei.

**Straturile:**

```
routes/    HTTP subțire: validare Zod, apelează o comandă
jobs/      BullMQ subțire: munca grea (OCR, Azure), raportează prin reacții
flows/     ScriptProductionFlow: pași, permisiuni, tranziții
ports/     OcrPort, SpeechPort, SpeechAccountResolver, UsageLedger, AudioStore, EmailSender, Clock
adapters/  ocr-service HTTP, tts-service HTTP, Postgres, SMTP
```

În `packages/shared` stau: etapele, tabela de tranziții, starea audio a replicii, rolurile, matricea de permisiuni și evenimentele (regula 1 din `AGENTS.md`).

## Fapte despre Azure (de verificat în Etapa 0)

**Verificate pe paginile oficiale în engleză, 2026-11-03:**

- **Cota F0:** 0,5 milioane de caractere neurale pe lună ([pagina de prețuri](https://azure.microsoft.com/en-us/pricing/details/cognitive-services/speech-services/)).
- **Ce se facturează:** caracterele din fiecare cerere procesată cu succes: litere, cifre, spații, tab-uri, punctuație și tot marcajul SSML, cu excepția tag-urilor `<speak>` și `<voice>`. Se numără fiecare code point Unicode, indiferent dacă iese audio. Contorul numără deci textul după escape-ul XML ([Text to speech overview](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/text-to-speech#billable-characters)).
- **Limite F0:** **20 de tranzacții pe 60 de secunde**, nereglabile ([Quotas and limits](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/speech-services-quotas-and-limits)). Audio maxim 10 minute pe cerere.
- **429:** pagina oficială spune că majoritatea erorilor 429 la vocile standard vin din capacitatea backend-ului pentru o voce într-o regiune, nu din cote. Deci 429 nu înseamnă automat „cota lunară s-a terminat”, iar codul trebuie să reîncerce cu backoff.
- **Alina:** `ro-RO-AlinaNeural` e în lista oficială, tip _Standard_ (feminin). Alături sunt `ro-RO-EmilNeural` (masculin) și voci HD noi, `ro-RO-Elena`, `ro-RO-Ioana` (feminine) și `ro-RO-Andrei`, `ro-RO-Radu` (masculine), toate `:MAI-Voice-2` ([Language and voice support](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support?tabs=tts)). Vocile HD nu sunt acoperite de planul actual: au alt preț și suport SSML mai restrâns.
- **Lista de voci:** `GET /tts/cognitiveservices/voices/list` cu cheia în `Ocp-Apim-Subscription-Key` ([REST reference](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech#get-a-list-of-voices)). Documentația nu spune că se facturează, iar definiția facturării vorbește doar despre caractere sintetizate.

**Neconfirmate oficial:**

- **Epuizarea cotei F0:** documentația oficială nu spune explicit. Răspunsuri de moderator pe Microsoft Q&A susțin că serviciul **se oprește până la resetul lunar** și că F0 **nu trece automat pe plată**, fiindcă pentru facturare trebuie trecut manual pe S0. Planul presupune asta, iar manualul din Etapa 4 (buget artificial ~300) acoperă doar contorul nostru, nu epuizarea reală.
- **Resetul cotei:** nicio pagină oficială nu dă data. Presupunem luna calendaristică (UTC). `UsageLedger` o poate trata ca parametru.
- **Termenii pentru stocarea și reutilizarea audio-ului:** nu am găsit textul Microsoft Product Terms. Răspunsuri comunitare spun că audio-ul din voci neurale prebuilt se poate folosi, inclusiv comercial, **doar pe nivelul plătit**, cu obligația de a anunța că e sintetic și interdicția de a-l folosi pentru a antrena un TTS concurent. Nu am putut confirma ce se aplică pe F0. **Decis cu Andrei pe 2026-11-17:** stocăm audio-ul Azure permanent. Osvald e deocamdată necomercial și nu aduce bani. Dacă proiectul devine comercial, citim Product Terms și trecem pe S0 înainte de lansare.

**Dimensiunea pieselor existente**, în caractere de dialog: Avarul 98.024, Don Juan 92.087, Tartuffe 87.796.

## Etape de implementare

Fiecare etapă se încheie cu aplicația funcțională, testele verzi și typecheck-ul și lint-ul curate. Etapele 1–3 nu au nevoie de cheia Azure.

### Etapa 0: pregătire

**Andrei:**

- [ ] cont Azure cu abonament;
- [ ] resursă **Speech**, tier **Free F0**, regiunea **West Europe**;
- [ ] în `.env` din rădăcina proiectului (ignorat de git): `AZURE_SPEECH_KEY=…` și `AZURE_SPEECH_REGION=westeurope`. **Cheia nu se trimite în chat.**
- [ ] opțional, o alertă de buget în Azure Cost Management, de exemplu la 1 USD.

**AI:**

- [x] verifică pe paginile oficiale în engleză fiecare punct „neverificat” de mai sus și actualizează această secțiune (făcut 2026-11-03; rămân trei puncte neconfirmate oficial);
- [x] după ce Andrei confirmă că cheia e pusă: un singur apel de listare a vocilor, care nu consumă caractere, ca să confirme că cheia și regiunea merg și că Alina există. **Făcut 2026-11-03:** HTTP 200, 1025 de voci, `ro-RO-AlinaNeural` (feminin, GA, 48 kHz) și `ro-RO-EmilNeural` (masculin, GA) sunt disponibile. Celelalte voci `ro-RO` (Dragon, MAI-Voice) sunt _Preview_.

**Abatere de la plan:** resursa e în **Sweden Central** (`AZURE_SPEECH_REGION=swedencentral`), nu West Europe, fiindcă Andrei n-a putut crea resursa în West Europe. Regiunea rămâne configurabilă, iar endpoint-ul se construiește din ea. Cheia stă în `.env` din rădăcină.

### Etapa 1: fundația fluxului

- etapele, tranzițiile și evenimentele în `shared`;
- coloanele `stage`, `stage_entered_at` și `run_id` pe `scripts`, cu migrarea statusurilor vechi: `parsed` devine `in_review`, `uploaded` și `parsing` devin `extracting`, `failed` rămâne `failed`;
- `ScriptProductionFlow` cu `startImport`, `onExtractionCompleted`, `onExtractionFailed`, `reparse` și `delete`, plus rezumatele de pierderi;
- schimbări de etapă condiționate, verificarea `runId` și jobul periodic de recuperare;
- ruta de upload și jobul de parsare devin subțiri, iar frontend-ul citește `stage`;
- teste pe flux cu porturi false: tranziții, evenimente vechi, concurență, recuperare.

**Făcut 2026-11-03.** Abateri și detalii de implementare:

- **`status` e înlocuit complet acum, nu în Etapa 5.** Migrarea `0003` adaugă coloanele și mapează statusurile, iar `0004` șterge coloana `status` și enum-ul `script_status`. Clientul primește `stage` și `stageEnteredAt`. `runId` nu iese din server.
- **ID-ul jobului e `scriptId_runId`**, nu `scriptId:runId`, fiindcă BullMQ 6 respinge `:` în ID-urile custom.
- **Reacțiile întorc `StageChanged | StaleReaction`.** O reacție pentru o rulare veche (reparse, ștergere, livrare dublă) primește `{ kind: 'stale' }` și nu scrie nimic.
- **Fluxul scrie direct în Postgres** prin Drizzle, fără un port de repository: garanțiile lui sunt proprietăți ale SQL-ului. Porturile din Etapa 1 sunt `ExtractionQueue`, `SourceFileStore` și `Clock`. Testele fluxului rulează pe Postgres real, cu acestea false.
- **Rute noi:** `GET /scripts/:id/reparse-preview` și `GET /scripts/:id/delete-preview` întorc `LossSummary`. Frontend-ul le arată în dialogul de confirmare. `editedLineCount` și `synthesizedCharacterCount` sunt deocamdată 0 (TODO pentru Etapele 3 și 4).
- **Jobul de recuperare** e un job scheduler BullMQ (`script-recovery`), pornit de worker. Intervalul e `SCRIPT_RECOVERY_INTERVAL_MS` (implicit 5 min), iar perioada de grație e `SCRIPT_RECOVERY_GRACE_MS` (implicit 60 s). Coada e idempotentă per rulare, deci un job care încă așteaptă nu se dublează. Un job eșuat definitiv fără să fi anunțat fluxul (de exemplu după un stall) trece scriptul în `failed`.
- **Upload cu Redis căzut:** scriptul rămâne în `extracting`, iar recuperarea îl pune în coadă. Așa dispare vechiul TODO cu outbox.
- **Joburile vechi din coadă** (fără `runId`) sunt respinse ca `UnrecoverableError`. Scripturile lor, migrate în `extracting`, sunt repuse în coadă de recuperare.

**Întrebare deschisă (Andrei):** condiția `WHERE stage = … AND run_id = …` folosește starea citită de comandă pe server. Protejează două cereri simultane, dar nu și un dispozitiv cu ecran vechi: un reparse confirmat pe baza unui rezumat vechi trece dacă scriptul s-a schimbat între timp. Varianta strictă: clientul trimite etapa văzută (`expectedStage`) și primește 409 dacă nu se mai potrivește. **Decis 2026-11-17: varianta strictă**, în pasul 4.3.

### Etapa 2: workspace-uri, roluri, invitații

- tabelele `workspaces`, `workspace_members` (un singur `editor`, garantat de un index unic parțial) și `invitations` (token, e-mail, expirare);
- migrare: fiecare utilizator existent primește un workspace personal în care e editor, iar scripturile primesc `workspace_id`;
- `authorize` în fiecare comandă, iar citirile sunt limitate la membrii workspace-ului;
- transferul atomic al rolului de editor;
- `EmailSender` cu un adaptor SMTP (nodemailer) și Mailpit în `docker-compose`;
- în frontend: alegerea workspace-ului, lista de membri, invitarea și acceptarea invitației;
- teste: matricea de permisiuni, invariantul „un singur editor”, invitații expirate sau refolosite.

**Făcut 2026-11-03.** Decizii luate cu Andrei la pornire și detalii de implementare:

- **Acceptarea cere contul cu exact adresa invitată.** Un link trimis mai departe nu dă acces altcuiva (403 cu adresa corectă în mesaj). Linkul merge o singură dată: o invitație acceptată, anulată sau expirată primește 409. Rândul invitației e blocat la acceptare, deci două click-uri simultane nu reușesc amândouă.
- **E-mailul pleacă direct din request** (nodemailer, timeout-uri scurte), nu printr-un job BullMQ. Dacă SMTP pică, invitația rămâne salvată, răspunsul spune `emailSent: false`, iar editorul are „Resend”. Tokenul nu se stochează (doar SHA-256), deci retrimiterea emite un link nou și îl anulează pe cel vechi. O invitație nouă către aceeași adresă o anulează pe cea deschisă (index unic parțial).
- **Migrarea `0005` șterge scripturile anonime** (`user_id IS NULL`). Nu exista niciunul, iar PDF-urile lor ar fi rămas în `UPLOAD_DIR`. Verificată pe o copie a bazei de dev: fiecare utilizator are un workspace personal („<nume>'s workspace”) în care e editor, iar scripturile au trecut în workspace-ul celui care le-a încărcat. `scripts.user_id` rămâne ca „cine a încărcat”.
- **Operații pe membri:** creare workspace (oricine, devine editor), redenumire, scoaterea unui membru, anularea unei invitații și transferul rolului de editor. **Membrul nu poate pleca singur** (Andrei n-a inclus asta acum). Editorul nu se poate scoate pe sine, doar transferă rolul.
- **Un singur editor:** index unic parțial `WHERE role = 'editor'`. „Cel puțin unul” e garantat de cod: editorul nu poate fi scos. Transferul blochează rândul workspace-ului, verifică rolul în tranzacție, retrogradează apoi promovează. Două transferuri simultane: unul trece, celălalt primește 403.
- **Permisiunile:** matricea `ROLE_PERMISSIONS` și `can()` sunt în `shared/src/workspace.ts`. Backend-ul o aplică prin `flows/authorization.ts`: cine nu e membru primește 404 (ca un id inexistent), un membru fără permisiune primește 403. Rolul se citește mereu din baza de date, nu din token.
- **`confirmGender` e mutat acum în `ScriptProductionFlow`** (doar autorizarea `script:edit`), ca PATCH-ul de gen să treacă prin `authorize`. Limitarea la `in_review` și `ready` rămâne pentru Etapa 3.
- **Rute:** `GET /scripts?workspaceId=` (obligatoriu), `POST /scripts/upload?workspaceId=`, `/workspaces` (listă, creare, redenumire, membri, `POST /:id/editor`, invitații cu `resend` și anulare) și `/invitations/:token` (previzualizare publică, `POST …/accept` autentificat). Un upload refuzat își șterge fișierul.
- **Configurare nouă:** `APP_BASE_URL` (linkul din e-mail), `SMTP_URL`, `MAIL_FROM` și `INVITATION_TTL_HOURS` (implicit 168). Mailpit e în `docker-compose` (`axllent/mailpit:v1`, SMTP 1025, inbox pe http://localhost:8025).
- **Frontend:** `workspaceStore` (alegerea salvată în `localStorage`, `canIn`/`canHere` după aceeași matrice), comutator de workspace și „New workspace” pe Home, pagina `/workspaces/:id` (membri, invitare, invitații deschise, „Make editor”, „Remove”) și pagina publică `/invitations/:token`, care trimite la login cu adresa precompletată. Membrii nu văd upload, reparse, delete, iar genul e dezactivat în repetiție. Vocile locale de repetiție rămân la alegerea fiecăruia.

**De făcut de Andrei:** reconstruiește imaginile `backend` și `worker`, pornește `mailpit` și rulează `pnpm db:migrate` pe baza de dev. Ecranele noi n-au fost încercate manual în browser.

### Etapa 3: review

- corecții automate de OCR la extragere: `ǎ` și `ā` devin `ă`, iar `ş` și `ţ` cu sedilă devin `ș` și `ț` cu virgulă;
- `reviseLine`, permis doar editorului și doar în `in_review` sau `ready`, plus starea audio per replică;
- `confirmGender` și `castVoice` salvate pe server. Azi vocile stau doar în memoria aplicației, în `voiceByCharacterId` din `rehearsalStore`;
- ecranul de review: toate replicile, filtre (replici suspecte, pe personaj, pe scenă), editare directă și panoul de gen și voce.

**Făcut 2026-11-04.** Decizii și detalii de implementare (luate fără întrebări deschise, de revăzut dacă vreuna nu convine):

- **Corecțiile OCR** sunt în `parsing/ocr-corrections.ts` și rulează în jobul de parsare, pe textul întreg, înainte de parser (deci și etichetele de vorbitor și numele personajelor ies corecte). Se aplică doar când `OCR_LANGUAGE` e română, fiindcă `ş` și `ā` sunt litere legitime în alte limbi. Textul se compune întâi în NFC, ca un `a` urmat de un accent separat să fie văzut ca o singură literă.
- **Replica păstrează textul extras.** Migrarea `0006` adaugă `lines.original_text` (nenul doar cât timp revizia diferă de extras; o revenire la text îl golește la loc) și `lines.audio_state` (`none | up_to_date | stale`). `editedLineCount` din rezumatul de pierderi numără acum replicile cu `original_text`.
- **`reviseLine`, `castVoice` și `confirmGender` rulează doar în `in_review` și `ready`**, cu rândul scriptului blocat (`FOR UPDATE`) în tranzacție: o revizie și un submit se așteaptă una pe alta, deci o replică nu se schimbă sub o generare care tocmai a pornit. În orice altă etapă primesc 409.
- **Starea audio:** o editare sau o voce nouă fac `up_to_date` → `stale`; scriptul rămâne `ready`. Nimic nu setează încă `up_to_date` (Etapa 4).
- **Vocea castată** stă în `characters.voice_id` (`<provider>:<voice>`, cum cere `ttsVoiceSchema`) și se setează prin `PUT /scripts/:id/characters/:characterId/voice`; `null` o șterge. Fluxul o validează pe portul `VoiceCatalog` (adaptor peste lista de voci a serviciului TTS): o voce necunoscută primește 400, iar un serviciu TTS căzut primește 503, ca să nu fie confundat cu o voce greșită. Genul și vocea sunt decizii separate: schimbarea genului nu schimbă vocea.
- **Reparse-ul păstrează** genurile manuale și vocile castate (după numele personajului) și **pierde** textul revizuit, cum scria planul.
- **Replici suspecte:** `shared/src/line-review.ts` le calculează din text (vorbitor nepotrivit cu un personaj, text fără litere, simboluri rătăcite, cifră în cuvânt, cuvânt spart în litere, majusculă în cuvânt, diacritice cedilă sau caron rămase). Nu se stochează. O replică revizuită nu mai e judecată după text.
- **Repetiția** folosește întâi vocea castată de editor, deci toți membrii aud aceleași voci; alegerea făcută de mână pe un dispozitiv rămâne deasupra, iar un dispozitiv căzut pe motorul propriu (ale cărui voci nu au id-urile serverului) alege local, ca înainte. Genul din setările repetiției se schimbă doar în `in_review` și `ready`.
- **Ecranul de review** (`/scripts/:id/review`, `ScriptReviewPage.vue`, starea în `reviewStore`): tab „Lines” (filtre pe scenă, personaj și replici suspecte; editare pe loc, cu „Restore extracted text”; 150 de rânduri odată) și tab „Cast” (gen, voce, previzualizare pe prima replică a rolului, prin `/tts/speak`). Membrii sunt trimiși înapoi la pagina scriptului. `previewVoice` cu Azure rămâne în Etapa 4.

**De făcut de Andrei:** rulează `pnpm db:migrate` (migrarea `0006`) pe baza de dev și reconstruiește imaginile `backend` și `worker`. Ecranul nou n-a fost încercat manual în browser.

**Pentru Etapa 4:** o schimbare a vocii spre una offline ar trebui să readucă replicile la `none`, nu la `stale` (vezi TODO în `markCharacterAudioStale`).

### Etapa 4: Azure și generare

Spartă în pași pe 2026-11-17. După fiecare pas aplicația merge, iar testele, typecheck-ul și lint-ul sunt curate. Pașii 4.1–4.2 țin doar de serviciul TTS, pașii 4.3–4.6 de backend, iar 4.7 de frontend; 4.7 poate începe după 4.5, cu jobul simulat.

**De ce începem cu Azure, nu cu backend-ul:** singura necunoscută reală e cum se comportă Azure (formatul audio, SSML-ul acceptat, cum numără caracterele, ce erori dă). Contorul, jobul și estimarea se sprijină toate pe asta. Un apel real mic, la capătul pasului 4.1, verifică presupunerile înainte să construim pe ele. `expectedStage` (4.3) e independent și mic, dar trebuie să existe înainte ca 4.5 să adauge comenzile noi.

**Rămas de făcut de Andrei din Etapele 2–3:** `pnpm db:migrate` (migrarea `0006`), reconstruirea imaginilor `backend` și `worker`, încercarea manuală în browser a ecranelor de workspace și review.

#### 4.1 Providerul `azure` în serviciul TTS

- SSML cu escape XML (`&`, `<`, `>`; ghilimelele rămân neschimbate, fiindcă într-un nod text ar adăuga doar caractere facturate), după normalizarea diacriticelor cu sedilă la cele cu virgulă;
- vocile vin din lista Azure, filtrate pe `TTS_AZURE_VOICES` (implicit `ro-RO-AlinaNeural`), cu lista ținută în memorie;
- ieșire WAV mono la 24 kHz, același format ca restul providerilor;
- maparea erorilor: 401 sau 403 înseamnă provider indisponibil (cheie greșită), la 429 se respectă `Retry-After` și se reîncearcă cu backoff, iar 5xx e eroare temporară;
- un limitator local sub limita F0 (20 de cereri în 60 s);
- fără `AZURE_SPEECH_KEY`, providerul nu apare, iar serviciul merge normal cu Piper și MMS;
- răspunsul raportează câte caractere facturabile a trimis (textul SSML după escape, fără `<speak>` și `<voice>`);
- teste cu Azure simulat: SSML și escape, parsarea vocilor, erorile, limitatorul, pornirea fără cheie;
- **la final, un apel real:** o propoziție scurtă (sub 100 de caractere) cu Alina, ca să confirmăm cheia, regiunea `swedencentral`, formatul audio și numărarea caracterelor.

**Făcut 2026-11-17.** Cod în `packages/tts-service/app/providers/azure.py`, 46 de teste verzi (23 noi, în `tests/test_azure.py`), plus un apel real. Detalii și abateri:

- **Providerul e dezactivat implicit.** `azure` nu e în `TTS_PROVIDERS` decât dacă îl adaugi (implicit rămâne `piper,mms`). Fără cheie nu apare oricum. Motivul: până la pasul 4.4 nu există contor în backend, iar `/tts/speak` ar expune vocea Alina oricărei previzualizări sau repetiții, cu consum de cotă necontorizat. De activat la 4.4–4.5, când previzualizarea trece prin `UsageLedger`.
- **Ieșire:** PCM brut 24 kHz pe 16 biți (`raw-24khz-16bit-mono-pcm`), împachetat în WAV de serviciu, ca la ceilalți provideri.
- **Caractere facturabile:** `Audio.billed_characters` (nou în contractul providerilor, 0 pentru Piper și MMS) și antetul de răspuns `x-tts-billed-characters`. Numărul e lungimea textului după escape, în code points, fără `<speak>` și `<voice>`. Un cache hit întoarce 0.
- **Erori:** 401 sau 403 înseamnă `503` (fără reîncercări); 429 așteaptă `Retry-After` (maximum 30 s, altfel backoff 1, 2, 4 s) și reîncearcă de până la 4 ori, apoi răspunde `429` cu `Retry-After`; 5xx și erorile de rețea se reîncearcă, apoi `502`; orice alt 4xx e `502` imediat. Fiecare încercare ocupă un loc în limitator.
- **Limitator:** fereastră glisantă, 18 cereri pe minut (`TTS_AZURE_MAX_REQUESTS_PER_MINUTE`), sub cele 20 ale F0. Blochează firul de lucru, nu serviciul.
- **Lista de voci** se încarcă într-un fir de fundal, cu reîncercări, ca pornirea să nu depindă de Azure. Până se încarcă, `/voices` nu are intrarea Azure; `synthesize` merge oricum pentru vocile configurate.
- **Apel real:** lista de voci (`ro-RO-AlinaNeural`, feminin, vizibilă prin `/voices`) și o sinteză de 25 de caractere: `"Bună ziua & Ţara noastră."` a dat WAV 24 kHz mono, 2,58 s, `x-tts-billed-characters: 29` (25 de caractere plus 4 din `&amp;`), cu sedila corectată în `Ț`. A doua cerere a venit din cache cu 0. Au fost consumate 29 de caractere din cota F0. Cifra de 29 rămâne de confruntat cu metrica „Synthesized Characters” din portalul Azure la 4.8.

#### 4.2 Stocarea audio permanentă

- fișiere după conținut, cu cheia `hash(voiceId + text exact)`, într-un volum separat de cache-ul LRU de 512 MB din `tts-service/app/cache.py`;
- o cerere pentru o cheie deja stocată nu ajunge la Azure și nu consumă caractere;
- un endpoint de citire după cheie, ca repetiția să redea audio-ul fără să sintetizeze din nou;
- un job de curățare a fișierelor nefolosite, pe baza listei de chei încă referite, primită de la backend;
- teste: cheie existentă fără apel la provider, scriere atomică (fără fișiere pe jumătate), curățarea.

**Făcut 2026-11-17.** Cod în `packages/tts-service/app/store.py` și rutele din `routers/tts.py`; 56 de teste verzi (10 noi, în `tests/test_store.py`). Detalii:

- **Volum separat:** `tts-library` montat la `/library` (`TTS_STORE_DIR`), în afara `/data`, unde cache-ul LRU taie după mărime. Nimic din store nu se evacuează după dimensiune.
- **Cheia** e aceeași `hash(voiceId + text exact)` ca în cache (32 hex), deci backend-ul o poate calcula identic.
- **`POST /store {text, voice_id}`** sintetizează în store doar dacă lipsește; răspunde `{key, stored, billed_characters}`. Cheie existentă: 0 caractere, fără apel la provider. Dacă linia e deja în cache-ul LRU (o previzualizare), se copiază de acolo, tot fără apel.
- **`GET /store/{key}`** întoarce WAV-ul (404 și pentru o cheie malformată; cheile sunt validate ca 32 hex, nu ajung la sistemul de fișiere altfel).
- **`POST /store/prune {keep: [...]}`** șterge fișierele nelistate. **Abatere/adăugare:** fișierele mai tinere de `TTS_STORE_PRUNE_MIN_AGE_SECONDS` (implicit 3600) scapă chiar dacă nu sunt listate, fiindcă backend-ul poate să fi citit lista chiar înainte să se termine o generare, iar audio-ul proaspăt a consumat deja cotă. Curăță și resturile `.part` vechi.
- **Scriere atomică:** fișier temporar unic per scriere, apoi rename; o scriere eșuată nu lasă nimic pe disc.
- **De apelat:** jobul care cheamă `prune` periodic vine la 4.6, cu lista de chei din baza de date.

**De făcut de Andrei:** reconstruiește imaginea `tts-service` (volumul `tts-library` apare singur).

#### 4.3 `expectedStage` pe comenzile existente

- comenzile care schimbă scriptul (`reparse`, `delete`, `reviseLine`, `confirmGender`, `castVoice`) primesc etapa văzută de client și răspund cu 409 dacă nu se mai potrivește;
- schema cererii în `shared`, iar frontend-ul trimite etapa din store și, la 409, reîncarcă scriptul cu un mesaj clar;
- teste: comandă cu etapa veche, două dispozitive.

**Făcut 2026-11-17.** Detalii:

- **`expectedStage` e obligatoriu** (400 dacă lipsește). Schema e `expectedStageSchema` în `shared/src/script-stage.ts`; bodyurile `updateCharacterBodySchema`, `castVoiceBodySchema` și `reviseLineBodySchema` o extind. `POST /reparse` primește un body cu ea, iar `DELETE /scripts/:id` o primește ca query (`?expectedStage=`), fiindcă DELETE nu are body.
- **Ordinea:** `authorize` întâi, apoi verificarea etapei, deci un membru fără drept primește 403 și nu află etapa. Comenzile de review compară etapa pe rândul blocat (`lockForReview`), iar `reparse` și `delete` pe rândul citit, plus condiția din `UPDATE`/`DELETE … WHERE stage AND run_id`. `delete` e acum condiționat ca `reparse`: o schimbare de etapă între citire și ștergere dă 409, nu o ștergere tăcută.
- **Frontend:** `scriptStore.command()` trimite etapa din store (`currentScript`, altfel din listă). La 409 reîncarcă scriptul, reia urmărirea dacă e în lucru și arată „This script changed in the meantime and was reloaded. Check it and try again.”. Acțiunea nu se aplică singură după reîncărcare.
- **Teste:** comenzile cu etapa veche nu scriu nimic, scenariul „două dispozitive” (A face reparse, B confirmă ștergerea pe ecranul vechi) și 409/400 prin HTTP; în frontend, reîncărcarea după 409 și retrimiterea cu etapa nouă.

#### 4.4 Porturile din backend

- `SpeechAccountResolver.accountFor(workspaceId)`, deocamdată mereu `global`, cu cheia din `.env`;
- `UsageLedger`: tabel nou per `accountId` și lună (UTC), rezervare atomică înainte de apel și eliberare la eșec, buget implicit 450.000, configurabil;
- `SpeechPort` și `AudioStore`, cu adaptoare HTTP peste serviciul TTS;
- teste pe Postgres real: rezervări simultane care nu depășesc bugetul, eliberarea la eșec, trecerea în luna următoare.

**Făcut 2026-11-17.** Porturile sunt în `backend/src/ports`, adaptoarele în `src/adapters`; 8 teste noi pe Postgres (`usage-ledger.test.ts`) și 9 pe adaptoarele HTTP (`tts-speech.test.ts`). Detalii:

- **Tabelul `speech_usage`** (migrarea `0007`): cheie `(account_id, period)`, `period` = `YYYY-MM` UTC, `used_characters` cu `CHECK >= 0`.
- **`UsageLedger`** are `reserve`, `release`, `settle` și `status`. Rezervarea e un singur `INSERT … ON CONFLICT DO UPDATE … WHERE used + n <= buget`, deci 30 de rezervări simultane nu depășesc bugetul (testat). **Adăugare față de plan:** `settle(rezervare, caractereFacturate)` înlocuiește suma rezervată cu cea facturată de Azure (cu `&` → `&amp;` iese cu câteva caractere în plus, ca la 29 vs 25 la 4.1). Poate depăși bugetul cu puțin, fiindcă caracterele sunt deja consumate. `release` și `settle` lucrează pe luna în care s-a făcut rezervarea, nu pe cea curentă.
- **Buget:** `SPEECH_MONTHLY_BUDGET`, implicit 450.000.
- **`SpeechPort`** (`store`, `preview`) aruncă `SpeechError` cu `kind` `busy` (429, cu `retryAfterSeconds`), `unavailable` (503 sau serviciu căzut) sau `failed`. Pentru 4.6, `busy` înseamnă reîncercare cu backoff, nu epuizarea cotei. **`AudioStore`** are `read` (null la 404) și `prune`. `TtsClient` a primit `storeLine`, `readStored`, `pruneStore` și `billedCharacters` pe `synthesize`.
- **`SpeechAccountResolver`** întoarce mereu `global`. Cheia Azure rămâne în mediul serviciului TTS, nu în backend.
- **Nu sunt încă injectate în `ScriptProductionFlow`:** le conectează 4.5, când există comenzi care le folosesc. Providerul `azure` rămâne dezactivat în `TTS_PROVIDERS` până atunci.

**De făcut de Andrei:** `pnpm db:migrate` (migrarea `0007`).

#### 4.5 Comenzile și reacțiile din flux

- `estimateSynthesis` (caracterele replicilor `none` și `stale` cu voce Azure, procentul din cota rămasă), `previewVoice` cu Azure (numărat în buget), `submitForSynthesis`, `stopSynthesis` și `resumeSynthesis`;
- reacțiile `onSynthesisProgress`, `onSynthesisCompleted` și `onSynthesisPaused('budget')`;
- recuperarea scripturilor blocate în `synthesizing`, ca la `extracting`;
- `synthesizedCharacterCount` în rezumatul de pierderi;
- o voce schimbată pe una offline readuce replicile la `none`, nu la `stale` (TODO-ul din `markCharacterAudioStale`);
- teste pe tranziții, `runId` vechi și concurența cu `reviseLine`.

**Făcut 2026-11-17.** Cod în `flows/script-production-flow.ts`; 246 de teste verzi în backend (17 noi pe flux, pe Postgres real). Detalii și abateri:

- **Permisiune nouă `script:synthesize`** (doar editorul): estimare, previzualizare Azure, submit, stop, resume.
- **Comenzi:** `estimateSynthesis` (linii cu voce `azure:` și audio `none`/`stale`, în caractere de text, cu `percentOfRemaining` și `fitsBudget`; Azure facturează puțin peste), `previewVoice` (rezervă, apelează, `settle` sau `release`; 409 `BudgetExhaustedError` când nu ajunge bugetul), `submitForSynthesis` (blochează rândul ca `reviseLine`, 409 dacă nicio linie nu cere audio, rulare nouă), `stopSynthesis` și `resumeSynthesis` (rulare nouă, deci reacțiile jobului vechi devin `stale`; audio-ul făcut rămâne).
- **Reacții:** `isSynthesisRunCurrent`, `onSynthesisProgress(run, lineId, billedCharacters)` (linia devine `up_to_date`, caracterele facturate se adună în `lines.synthesized_characters`, migrarea `0008`), `onSynthesisCompleted`, `onSynthesisPaused('budget')`. **Adăugare față de plan:** `onSynthesisFailed` (`synthesizing` → `in_review`), pentru un job picat definitiv; mesajul doar se loghează (TODO).
- **Recuperare:** `recoverStuckSynthesis`, apelată de același job periodic de recuperare, care adună cele două rapoarte.
- **`synthesizedCharacterCount`** din rezumatul de pierderi e suma `lines.synthesized_characters`, deci include audio-ul devenit între timp `stale` sau `none`.
- **Voce schimbată:** `resetCharacterAudio` pune replicile pe `stale` doar între voci Azure, altfel pe `none`.
- **Rute noi:** `GET /scripts/:id/synthesis-estimate`, `POST /scripts/:id/preview-voice`, `POST /scripts/:id/synthesis`, `…/synthesis/stop`, `…/synthesis/resume` (toate 202 cu `{script}`, cu `expectedStage`). `SpeechError` e tradus în 429/503/502.
- **`/tts/speak` refuză vocile `azure:` (400)**, ca să nu consume cota necontorizat. Providerul rămâne dezactivat în `TTS_PROVIDERS` până la 4.6–4.8.
- **Port nou `SynthesisQueue`**; în aplicație e deocamdată `pendingSynthesisQueue` (nu face nimic), deci un script trimis stă în `synthesizing` până la 4.6 și poate fi oprit.
- **Neacoperit de teste:** rutele noi prin HTTP.

**De făcut de Andrei:** `pnpm db:migrate` (migrarea `0008`).

#### 4.6 Jobul de generare

- procesează doar replicile `none` și `stale` cu voce Azure; didascaliile rămân pe vocile offline;
- înainte de fiecare apel verifică etapa și `runId`, apoi rezervă caracterele;
- raportează progresul și durata estimată, din ritmul real;
- trece în `paused_budget` când bugetul nu mai ajunge și se oprește la `stopSynthesis`;
- teste cu Azure simulat: oprire la mijloc, buget epuizat la mijloc, reluare, replici deja stocate fără caractere consumate.

**Făcut 2026-11-17.** Cod în `queue/jobs/script-synthesis.ts` (jobul), `adapters/bullmq-synthesis-queue.ts` (coada `script-synthesis`, înlocuiește `pendingSynthesisQueue`, șters) și `queue/jobs/audio-prune.ts`; 8 teste noi pe Postgres real (`script-synthesis-job.test.ts`), 254 verzi în backend. Detalii și abateri:

- **Jobul nu ține stare:** la fiecare pas cere fluxului următoarea replică în ordinea lecturii (`nextSynthesisLine`, același filtru ca estimarea; `null` dacă rularea nu mai e curentă). O reîncercare sau o re-punere în coadă de către recuperare continuă de unde e baza de date, iar o replică deja în store costă 0 caractere.
- **Pe replică:** rezervă caracterele (code points), la refuz `onSynthesisPaused('budget')`; `store` cu așteptare la `busy` (`Retry-After`, maximum 30 s, până la 5 reîncercări); la altă eroare eliberează rezervarea și aruncă; la succes `settle` la caracterele facturate, apoi `onSynthesisProgress`.
- **Eșec:** `onSynthesisFailed` doar la ultima încercare BullMQ (3, backoff 10 s), deci scriptul rămâne `synthesizing` cât timp se reîncearcă.
- **Progres și durată estimată:** `job.updateProgress({doneLines, remainingLines, billedCharacters, etaSeconds})`, cu ETA din ritmul real al încercării curente. **Atenție pentru 4.7:** progresul trăiește în Redis, iar API-ul nu îl expune încă. Fie îl citim din job, fie derivăm numărul de replici rămase din baza de date, iar ETA se calculează în frontend.
- **Migrarea `0009`:** `lines.audio_key` (cheia din store), setată de `onSynthesisProgress` (parametru nou, obligatoriu). Fără ea nu aveam ce lista la `prune`.
- **Prune:** job periodic (`AUDIO_PRUNE_INTERVAL_MS`, implicit 6 h) care trimite `audioKeysInUse()` la `POST /store/prune`. Cheia veche a unei replici regenerate iese din listă, deci se curăță.
- **Worker:** `worker.ts` pornește acum patru workeri (parsare, generare, recuperare, prune); `SCRIPT_SYNTHESIS_CONCURRENCY` (implicit 2).
- **Providerul `azure` rămâne dezactivat în `TTS_PROVIDERS`** până la 4.8, când îl activăm pentru testul cu cheia reală.
- **Neacoperit:** adaptorul BullMQ al cozii de generare (ca la extracție, fără Redis în teste).

**De făcut de Andrei:** `pnpm db:migrate` (migrarea `0009`) și reconstruirea imaginii `worker`.

#### 4.7 Frontend

- dialog de submit cu estimarea („X caractere, Y% din cota rămasă”);
- progres și durată estimată în `synthesizing`, butoane de stop și resume, mesaj pentru `paused_budget`;
- „N replici de regenerat” în `ready`;
- repetiția redă audio-ul stocat și citește cu vocile offline replicile fără audio, cu un indicator vizibil;
- starea în store-uri Pinia, redarea în spatele interfeței audio existente.

**Făcut 2026-11-17.** 258 de teste verzi în backend (4 noi) și 148 în frontend (~25 noi), typecheck, lint și Prettier curate. Detalii și abateri:

- **Abatere: o rută nouă în backend.** `GET /scripts/:id/lines/:lineId/audio` (orice membru, `script:read`) servește WAV-ul stocat, doar pentru replici `up_to_date` (altfel 404). Fără ea repetiția nu avea de unde să redea audio-ul, fiindcă `/tts/speak` refuză vocile `azure:`. Fluxul a primit portul `AudioStore` (`readLineAudio`), cablat în `app.ts` și `worker.ts`. Răspunsul are `cache-control: private, no-cache`, fiindcă aceeași replică primește alt audio când i se schimbă textul sau vocea. **Neacoperit:** ruta prin HTTP (e acoperită metoda din flux).
- **Progresul nu vine din Redis.** Detaliul scriptului are deja `audioState` pe fiecare replică și vocea fiecărui rol, deci replicile rămase se numără în frontend (`linesNeedingAudio`, `lib/synthesis.ts`). Pollingul existent (`watchParsing`, care urmărește și `synthesizing`) le renumără la fiecare 1,5 s; ETA vine din ritmul observat de la prima vedere a rulării, deci se stabilizează după câteva replici. Fără endpoint de progres, fără `job.updateProgress` citit. Limita pollingului pentru sinteză e 60 de minute, nu 10.
- **Dialogul de submit** (`ScriptDetailPage`): estimarea din `synthesis-estimate` („N replici, X caractere: Y% din cele rămase luna aceasta”) și avertisment când nu încape în buget. Doar editorul (`script:synthesize`) vede butoanele.
- **Panouri pe pagina scriptului:** `synthesizing` (bară de progres, replici făcute din total, durata rămasă, Stop), `paused_budget` (mesaj, Resume, Stop), iar în `in_review` și `ready` „N replici fără audio” / „N de regenerat” cu butonul Generate. Membrii văd panoul, fără butoane. Erorile comenzilor (inclusiv mesajul de la 409) apar acum și pe pagina scriptului, nu doar când scriptul lipsește.
- **Repetiția:** `voiceForLine` întoarce acum și `stored` (de unde se redă) și `isOfflineFallback`. O replică cu voce Azure și audio `up_to_date` se redă din store; una fără audio sau `stale` se citește cu vocea offline a rolului (aleasă după gen, doar din vocile offline: `offlineVoicesForAzureRoles`). Indicatori: mențiunea „offline voice — no audio generated” pe replică și o notă „N replici sunt citite cu o voce offline” sub antet.
- **Vocile Azure ies din toate listele de alegere locale** (`offlineVoices` în store): selectorul de voci, distribuirea automată și schimbarea de gen folosesc doar vocile offline, fiindcă o voce Azure aleasă de mână ar fi dat 400 la `/tts/speak`.
- **Interfața audio:** `SpeakRequest.stored` (opțional); doar `RemoteSpeechService` îl folosește. Un 404 pe audio-ul stocat (replică revizuită după încărcarea ecranului) citește replica local, **fără** să marcheze serverul ca picat. Motorul local nu primește niciodată un id de voce `azure:`.
- **Neacoperit de teste:** componentele Vue (panourile, dialogul) și redarea efectivă a unui WAV stocat; se verifică manual la 4.8.

**De făcut de Andrei:** reconstruiește imaginea `backend` (ruta nouă). Pentru încercarea manuală trebuie activat providerul `azure` în `TTS_PROVIDERS` (4.8).

#### 4.8 Test manual cu cheia reală

Sub ~2.000 de caractere: contorul nostru comparat cu metrica „Synthesized Characters” din portalul Azure, plus un buget setat artificial la ~300 de caractere, ca să vedem epuizarea fără să atingem cota reală.

### Etapa 5: finalizare

- `.env.example` și README;
- curățarea codului vechi bazat pe `status`;
- o parcurgere completă pe Salem: upload, review, submit, apoi repetiție cu Alina pe rolurile feminine (Abigail, Tituba, Susanna).

## Constrângeri care se aplică peste tot

- **`AGENTS.md`:**
  - tipurile și schemele comune stau doar în `packages/shared`;
  - backend-ul validează cu `fastify-type-provider-zod`;
  - operațiile grele rulează în BullMQ;
  - store-urile Pinia, nu componentele, țin starea;
  - TypeScript strict.
- **Paritate între platforme:** nimic nu depinde de ce e instalat pe dispozitiv, iar motoarele terțe stau în spatele unor provideri înlocuibili.
