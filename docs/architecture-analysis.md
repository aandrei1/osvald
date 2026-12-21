# Analiza Arhitecturii — Osvald

## 1. Rezumat Executiv

**Osvald** este o aplicație cross-platform de repetiții pentru actori, structurată ca un **monorepo pnpm + Turborepo** (TypeScript strict) acompaniat de **două microservicii Python (FastAPI)** în afara workspace-ului pnpm pentru sarcini ML/CPU-intensive (OCR și TTS).

**Stil arhitectural:**

- **Single Source of Truth:** `@osvald/shared` definește toate schemele Zod, tipurile TypeScript, matricea de permisiuni, state machine-ul scenariilor și euristicile pure de limbă/review.
- **Backend (Ports & Adapters + Application Flows):** API-ul Fastify delegă logica de business către orchestratori tranzacționali (`flows/`), izolați de infrastructură prin interfețe (`ports/`) și implementări concrete (`adapters/`). **PostgreSQL este sursa de adevăr** inclusiv pentru procesele asincrone (BullMQ este tratat ca mecanism de execuție/notificare, cu job de recovery periodic).
- **Frontend (Vue 3 + Ionic + Pinia + Capacitor):** SPA/mobilă cu stare în Pinia setup stores, validare runtime Zod pe răspunsurile HTTP și o abstracție clară pentru sinteza vocală (`SpeechService`).
- **Servicii Python izolate:** `ocr-service` (extracție text-layer + fallback PaddleOCR) și `tts-service` (Piper/MMS offline + Azure metered, cu cache LRU separat de stocarea permanentă).

> **Notă:** [README.md](../README.md) este parțial în urma codului: §1 și §5 nu menționează încă `tts-service`, `mailpit`, workflow-ul de review/sinteză și workspace-urile/invitațiile, deși acestea sunt implementate complet în cod și în [docker-compose.yml](../docker-compose.yml).

---

## 2. Diagrama de Arhitectură

```mermaid
flowchart LR
    subgraph Client["Frontend (Vue 3 + Ionic + Capacitor)"]
        UI["Views & Components"]
        Stores["Pinia Stores (auth, workspace, script, review, rehearsal)"]
        API["API Client (fetch + Zod)"]
        Speech["SpeechService (Remote -> Web / Native stub)"]
    end

    subgraph Backend["Backend Node.js (@osvald/backend)"]
        Fastify["Fastify API (REST + Zod + JWT)"]
        Flows["Application Flows (ScriptProductionFlow, Workspaces)"]
        Worker["BullMQ Worker Process (4 queues)"]
    end

    subgraph Data["Infrastructura"]
        PG[("PostgreSQL 18 (Drizzle ORM)")]
        Redis[("Redis 8 (BullMQ)")]
        Disk[("Shared Volume (uploads-data)")]
        Mailpit["SMTP / Mailpit"]
    end

    subgraph Python["Microservicii Python (FastAPI)"]
        OCR["ocr-service (pypdfium2 + optional PaddleOCR)"]
        TTS["tts-service (Piper, MMS, optional Azure)"]
        TTSCache[("tts-data (models + LRU cache)")]
        TTSLib[("tts-library (permanent audio)")]
    end

    UI --> Stores
    Stores --> API
    Stores --> Speech
    Speech -->|"POST /tts/speak & GET audio"| Fastify
    API -->|"REST JSON + Multipart"| Fastify
    Fastify --> Flows
    Flows --> PG
    Flows --> Redis
    Flows --> Disk
    Flows --> Mailpit
    Flows -->|"preview / speak / voices"| TTS

    Redis --> Worker
    Worker --> Flows
    Worker --> Disk
    Worker -->|"POST /ocr/pdf"| OCR
    Worker -->|"POST /store & /store/prune"| TTS
    TTS --> TTSCache
    TTS --> TTSLib
```

---

## 3. Topologia Pachetelor & Responsabilități

| Pachet / Serviciu                            | Stack                                                 | Rol principal                                                                                                                                      | Puncte cheie                                                                                                                                                                         |
| :------------------------------------------- | :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`packages/shared`** (`@osvald/shared`)     | TypeScript, Zod v4                                    | Contracte HTTP, tipuri, matrice permisiuni (`editor`/`member`), state machine (`SCRIPT_STAGES`), detecție limbă (`ro`/`en`), euristici OCR review. | [index.ts](../packages/shared/src/index.ts), [script-stage.ts](../packages/shared/src/script-stage.ts), [workspace-roles.ts](../packages/shared/src/workspace-roles.ts)              |
| **`packages/backend`** (`@osvald/backend`)   | Fastify, Drizzle, BullMQ, Argon2id, JWT               | API REST, autorizare pe workspace, orchestrare producție scenarii, parser de teatru, workeri asincroni, contabilizare buget TTS.                   | [app.ts](../packages/backend/src/app.ts), [script-production-flow.ts](../packages/backend/src/flows/script-production-flow.ts), [worker.ts](../packages/backend/src/queue/worker.ts) |
| **`packages/frontend`** (`@osvald/frontend`) | Vue 3, Vite, Pinia, Ionic 9, Capacitor                | UI web/mobil: biblioteci pe workspace, upload PDF, editor de review & voice casting, motor de repetiție cu cue-hiding.                             | [main.ts](../packages/frontend/src/main.ts), [api.ts](../packages/frontend/src/services/api.ts), [rehearsalStore.ts](../packages/frontend/src/stores/rehearsalStore.ts)              |
| **`packages/ocr-service`**                   | Python 3.12, FastAPI, pypdfium2, PaddleOCR (opțional) | Extracție text per pagină din PDF (text-layer rapid + fallback OCR pe pagini scanate) și OCR imagine. Nu parsează structura piesei.                | [main.py](../packages/ocr-service/app/main.py), [pdf.py](../packages/ocr-service/app/services/pdf.py), [paddle.py](../packages/ocr-service/app/services/paddle.py)                   |
| **`packages/tts-service`**                   | Python 3.12, FastAPI, Piper, MMS ONNX, Azure REST     | Sinteză vocală unificată (16-bit PCM WAV), cache LRU pentru voci gratuite, stocare permanentă pentru voci cu cost (Azure) + pruning.               | [main.py](../packages/tts-service/app/main.py), [registry.py](../packages/tts-service/app/providers/registry.py), [store.py](../packages/tts-service/app/store.py)                   |

---

## 4. Modelul de Date & State Machine

### 4.1 Schema PostgreSQL (Drizzle ORM)

Există **8 tabele** în [packages/backend/src/db/schema/](../packages/backend/src/db/schema/relations.ts):

- **Identitate & Acces:** `users` (Argon2id), `workspaces`, `workspace_members` (index parțial unic: cel mult un `editor` per workspace), `invitations` (stochează doar SHA-256 `token_hash`, index parțial unic pentru o singură invitație activă per `(workspace_id, email)`).
- **Domeniul Scenariu:** `scripts` (include `stage`, `stage_entered_at`, `run_id` pentru protecție împotriva joburilor stale), `scenes`, `characters` (`gender`, `gender_source`, `voice_id`), `lines` (`text`, `original_text`, `audio_state`, `audio_key`, `synthesized_characters`).
- **Contabilizare TTS:** `speech_usage` (`(account_id, period)` — rezervare/decontare atomică SQL pentru cota lunară Azure în [postgres-usage-ledger.ts](../packages/backend/src/adapters/postgres-usage-ledger.ts)).

### 4.2 Ciclul de Viață al unui Scenariu (`SCRIPT_STAGES`)

Mutațiile folosesc **optimistic concurrency** (`expectedStage` din client + `run_id` din worker) gestionat central în [script-production-flow.ts](../packages/backend/src/flows/script-production-flow.ts):

```mermaid
stateDiagram-v2
    [*] --> extracting : POST /scripts/upload (sau reparse)
    extracting --> in_review : OCR + Parser OK
    extracting --> failed : Eroare OCR / Parser
    failed --> extracting : Reparse

    in_review --> synthesizing : Submit synthesis (voci Azure)
    in_review --> ready : Ready (fara voci metered)

    synthesizing --> ready : Toate replicile sintetizate
    synthesizing --> paused_budget : Buget lunar epuizat
    synthesizing --> in_review : Stop / Eroare finala

    paused_budget --> synthesizing : Resume synthesis
    paused_budget --> in_review : Edit / Recast

    ready --> in_review : Reopen review / Edit
    ready --> extracting : Reparse
```

---

## 5. Fluxuri End-to-End (Vertical Slices)

### 5.1 Pipeline-ul de Producție (Upload → OCR → Review → Sinteză)

```mermaid
sequenceDiagram
    participant FE as Frontend (scriptStore)
    participant API as Fastify API
    participant DB as PostgreSQL
    participant Q as BullMQ Worker
    participant OCR as ocr-service
    participant TTS as tts-service

    FE->>API: POST /scripts/upload (PDF)
    API->>DB: Insert script (stage=extracting, run_id)
    API->>Q: Enqueue script-parsing
    API-->>FE: 201 Created

    loop Polling la 1.5s
        FE->>API: GET /scripts/:id
    end

    Q->>OCR: POST /ocr/pdf (timeout 15m)
    OCR-->>Q: Text per pagina (text-layer / PaddleOCR)
    Q->>Q: Cleanup + Diacritice RO + ScriptParser + GenderClassifier
    Q->>DB: Tranzactie (scenes, characters, lines, stage=in_review)

    Note over FE,API: Editorul corecteaza replici & asigneaza voci (ScriptReviewPage)

    FE->>API: POST /scripts/:id/synthesize (expectedStage=in_review)
    API->>DB: stage=synthesizing, new run_id
    API->>Q: Enqueue script-synthesis

    loop Per replica cu voce Azure
        Q->>DB: Rezervare atomica caractere (speech_usage)
        Q->>TTS: POST /store (text, voice_id)
        TTS-->>Q: audio_key + billed_characters
        Q->>DB: Update line (audio_state=up_to_date, audio_key)
    end
    Q->>DB: stage=ready
```

### 5.2 Workeri de Mentenanță (BullMQ Schedulers)

Pe lângă `script-parsing` și `script-synthesis`, [worker.ts](../packages/backend/src/queue/worker.ts) rulează două joburi recurente:

- **`script-recovery` (la 5 min):** detectează scenarii blocate în `extracting` sau `synthesizing` peste grace period (`60s`) și re-enqueuiește joburile lipsă sau marchează eșecul.
- **`audio-prune` (la 6 ore):** colectează toate `audio_key`-urile active din Postgres și apelează `POST /store/prune` pe `tts-service` pentru a șterge fișierele WAV orfane mai vechi de 1 oră.

### 5.3 Sesiunea de Repetiție (Frontend)

- [rehearsalStore.ts](../packages/frontend/src/stores/rehearsalStore.ts) gestionează mașina de stări a repetiției (folosind un `runToken` pentru a anula bucle async vechi la pauză/salt).
- Redarea trece prin [SpeechService](../packages/frontend/src/services/speech.ts):
  1. **Primar (`RemoteSpeechService`):** descarcă WAV din backend (`GET /scripts/:id/lines/:lineId/audio` pentru Azure pre-generat sau `POST /tts/speak` pentru Piper/MMS), face prefetch cu 1 replică în avans, păstrează 60 de `Blob`-uri în memorie și redă prin `HTMLAudioElement` (`playbackRate` + `preservesPitch`).
  2. **Fallback automat:** dacă serverul e indisponibil, degradează silențios la `WebSpeechService` (`window.speechSynthesis`). Pe nativ, `NativeSpeechService` este încă stub.

---

## 6. Conformitate cu [agents.md](../agents.md)

Aderarea la regulile proiectului este **foarte ridicată**:

- **Zero `any` și zero `@ts-ignore`** în `shared`, `backend` și `frontend`.
- **Single Source of Truth** respectat strict prin `@osvald/shared` + validare Zod pe ambele capete (`fastify-type-provider-zod` + `schema.parse()` în client).
- **Operațiuni grele în BullMQ** (OCR și sinteză Azure) fără blocarea event loop-ului Node.
- **Vue 3 `<script setup lang="ts">`** în toate componentele și **abstracție hardware** pe audio (`SpeechService`).

**Mici devieri punctuale:**

1. **Enum duplicat în DB:** [lines.ts](../packages/backend/src/db/schema/lines.ts#L11) hardcodează `['dialogue', 'direction']` în loc să importe un `LINE_TYPES` din `@osvald/shared` (spre deosebire de restul enum-urilor).
2. **Stare reactivă în afara Pinia:** [useHealth.ts](../packages/frontend/src/composables/useHealth.ts) păstrează singleton `ref`-uri la nivel de modul (asumat pentru diagnostice de prototip).
3. **Format TODO:** majoritatea fișierelor folosesc `// TODO(zona): ...` în loc de `// TODO: [Acțiune clară]`.

---

## 7. Bug-uri, Riscuri Arhitecturale & Recomandări

### 7.1 Bug-uri / Inconsistențe găsite direct în cod

1. **Bug în `POST /ocr` — `bbox` și `confidence` decalate:** în [paddle.py](../packages/ocr-service/app/services/paddle.py#L140-L156), `_sort_reading_order(texts, boxes)` reordonează doar lista `texts`, dar apoi bucla indexează `boxes[index]` și `scores[index]` ne-reordonate. (Nu afectează `POST /ocr/pdf`, care folosește doar `block.text`, dar corupe output-ul `POST /ocr`.)
2. **Race condition pe fișier temporar în cache-ul TTS:** [cache.py](../packages/tts-service/app/cache.py#L61) folosește un nume fix `{key}.part` (spre deosebire de `store.py`, care include `pid` + `monotonic_ns`). Cu `TTS_MAX_CONCURRENCY=2`, două cereri concurente pentru aceeași cheie se pot lovi la scriere.
3. **Config nepropagat (`TTS_ALLOW_DOWNLOAD`):** [registry.py](../packages/tts-service/app/providers/registry.py#L79) trimite `allow_download` către `MmsProvider`, dar omite `PiperProvider`.
4. **Parametrul `language` ignorat tăcut în `POST /ocr/pdf`:** [pdf.py](../packages/ocr-service/app/services/pdf.py) acceptă și returnează `language`, dar folosește mereu singleton-ul configurat global (`OCR_LANGUAGE`).
5. **Log URL greșit la pornirea backend-ului:** [index.ts](../packages/backend/src/index.ts#L32) loghează `openapi=/openapi/json`, dar ruta reală în [app.ts](../packages/backend/src/app.ts#L241) este `/openapi.json`.

### 7.2 Riscuri de Scalare & Producție

- **Cuplare pe disc local (Single-Host Constraint):**
  - PDF-urile sunt scrise pe volumul local `uploads-data` (partajat între `backend` și `worker`), iar audio-ul TTS pe volumele locale `tts-data` / `tts-library`. Scalarea orizontală multi-nod necesită migrare la Object Storage (S3/R2).
- **I/O sincron pe event loop-ul FastAPI în `tts-service`:**
  - În [tts.py](../packages/tts-service/app/routers/tts.py), `cache.get/put` și `store.get/put` rulează direct în `async def`; pe fiecare cache miss, `AudioCache.put()` face `glob()` + `stat()` pe toate `.wav`-urile sincron.
- **Polling greu pe mobil:**
  - [scriptStore.ts](../packages/frontend/src/stores/scriptStore.ts) face polling la `1.5s` pe `GET /scripts/:id` (întregul payload cu toate scenele și replicile) până la 60 de minute în timpul sintezei. Înlocuirea cu un endpoint ușor de status sau SSE va reduce drastic traficul.
- **Securitate & Hardening (pre-producție):**
  - Lipsă rate limiting pe `POST /auth/login` și `POST /tts/speak`.
  - Token-ul JWT trăiește în `localStorage` fără refresh token / revocare (pe nativ trebuie Keychain/Keystore).
  - Serviciile Python (`ocr-service`, `tts-service`, inclusiv destructivul `POST /store/prune`) nu au autentificare internă — se bazează exclusiv pe izolarea rețelei Docker.
  - Upload-ul PDF validează doar MIME/extensie, fără verificare de magic bytes `%PDF-`.
  - Trimiterea SMTP a invitațiilor și `POST /tts/speak` blochează cererea HTTP sincron (până la 10s la SMTP).
- **Worker coupling:**
  - Toți cei 4 workeri rulează într-un singur proces ([worker.ts](../packages/backend/src/queue/worker.ts)), iar `SCRIPT_PARSING_WORKER_ENABLED=false` îi dezactivează pe toți patru simultan.

### 7.3 Gap-uri Funcționale / Cross-Platform

- **Capacitor / Nativ:** [speech.native.ts](../packages/frontend/src/services/speech.native.ts) este stub; nu sunt instalate încă pluginuri Capacitor (TTS nativ, secure storage, keep-awake, deep links pentru `/invitations/:token`).
- **Funcționalitate neexpusă în UI:** [rehearsalStore.ts](../packages/frontend/src/stores/rehearsalStore.ts) are implementată complet logica de **A/B loop**, dar [RehearsalPage.vue](../packages/frontend/src/views/RehearsalPage.vue) nu expune încă controale pentru ea.
