---
title: Zadania — Etap 3 (UX urządzenia, Stabilność, Cykliczni Agenci)
slug: projekty/foxie-notes/zadania/etap-3-ux-i-stabilnosc
updated_at: 2026-11-30T17:32:00Z
tags: [zadania, etap-3, ux, firmware, agenci, foxie-notes]
---

# Zadania — Etap 3 (UX urządzenia, Stabilność, Cykliczni Agenci)

**Priorytet bieżący:** aktywny backlog po wdrożeniu Etapu 2B (`web/`) i chmurowych agentów Fazy 1–3.

Powiązane: [[projekty/foxie-notes/index|Foxie Notes]] · [[projekty/foxie-notes/status|Status i handoff]] · [[projekty/foxie-notes/sprzet-waveshare-v2|Sprzęt Waveshare V2]]

---

## Paczka 1 — Higiena vaulta, poprawka wyścigu `422` i automatyczny przegląd (Zakończone)
- [x] Wyjaśnić i naprawić przyczynę zaległych plików w `raw/inbox/`: dodać retry przy błędzie Git `422 Update is not a fast forward` w `github.ts` oraz ponowne scalanie `wiki/index.md` / `wiki/log.md` w `inboxOrganizer.ts` (`24/24` testy + redeploy `functions`) #backend #stabilnosc
- [x] Dodać kanonizację aliasów `foxie-notes` (`foxy-news`, `foxing-news`, `foxie-news`) i ochronę `sprzet-waveshare-v2.md` / `zadania/*` przed nadpisywaniem przez Organizatora #agenci #ochrona
- [x] Usunąć pomysł sprzętowy `wiki/pomysly/bateria-lipo-obudowa-waveshare` z `obsydianandwiki`, scalić `foxing-news` i notatki UX do zdalnego `wiki/projekty/foxie-notes/notatki.md`, naprawić `wiki/index.md` i przeprocesować 3 zaległe pliki z `raw/inbox/` (`0` pozostałych) #vault
- [x] Dodać skrypt `npm run vault:overview` oraz ustandaryzować reguły przeglądu całego vaulta i raportowania backlogu w `AGENTS.md` i `.agents/skills/obsidian-commit-sync/SKILL.md` #workflow
- [x] Dodać automatyczny `inboxSweeper` (`onSchedule` co 5 min + limit 3 prób `attempts` w `inbox_jobs`), aby `raw/inbox/` czyścił się sam bez ręcznej ingerencji #backend #agenci

---

## Paczka 2 — Quick Wins w firmware Waveshare V2 (Zakończone)
- [x] Wydłużyć maksymalny czas nagrywania z `60 s` do `120 s` (`MAX_DURATION_SEC = 120` w `firmware/include/audio_recorder.h` + `HTTP_RESPONSE_TIMEOUT_MS = 60000`) #firmware #ux
- [x] Wyłączyć ekran skanowania QR całkowicie z przycisków fizycznych (`onBootLongPress()` ignoruje wywołanie; Captive Portal wyłącznie jako fallback przy pustym SSID w NVS) #firmware #ux
- [x] Dodać ikonę trwającej synchronizacji Wi-Fi (`ICON_SYNC_16`) oraz licznik postępu kolejki SD (`SYNC 1/5`, `SYNC 1 z 5`) w `firmware/src/main.cpp` #firmware #ui
- [x] Wyliczyć realny bilans baterii (ile notatek na jednym ładowaniu) i zapisać wynik w dokumentacji sprzętowej (`sprzet-waveshare-v2.md`) #firmware #bateria

---

## Kolejne etapy (Następny krok)
- [x] **Szybkie wybudzanie (`firmware/`):** 3 czytelne stany (`Uśpiony -> Wybudzanie z loaderem -> Nagrywanie/Gotowy`), natychmiastowy partial refresh przez `nextPageToPrevious()` (~`439 ms` bez 3× mrugania), bezpośrednie przejście do nagrywania po wybudzeniu przyciskiem `BOOT` oraz nieblokujące Wi-Fi w tle (`startWifiConnectAsync` / `pollWifiConnectAsync`), zweryfikowane na `COM5` #firmware #ux
- [x] **Cykl życia zadań i spokojniejszy UX aplikacji webowej (`functions/` + `web/`):** wykluczono sugestie z `**/research.md` z głównej listy zadań (`wikiSync.ts`, `researchAgent.ts`), dodano automatyczne odhaczanie zadania „Zrobić research...” w notatce źródłowej, endpoint `POST /api/tasks/toggle` (`31/31` testów) oraz przeprojektowano `TasksView.tsx` (zwijany Quick Capture, filtry statusu/kategorii/tagów, grupowanie po tematach, klikalne checkboxy) i `WikiView.tsx` (filtry PARA, tagi, zagnieżdżone raporty `↳ Raport Research`, zwijane sekcje) #webapp #ux #backend
- [x] **Autonomiczny Agent Zamykacz Zadań (`taskReconciler` + hooki po akcjach i commitach):** automatyczne zamykanie zadań przez Organizatora (`completedTaskRefs` z głosu/tekstu, także cross-file), po commitach `docs(vault):` w webhooku GitHub (`sync-obsidian-vault.mjs` z tematami commitów), przez dwukierunkowy sync ukończonych zadań z Google Tasks (`googleWorkspace.listTasks`), cykliczny harmonogram `taskReconciler` (`every 60 minutes` + `wiki_meta/reconciler_state`), endpoint `POST /api/agents/reconcile-tasks` oraz przycisk **Porządkuj zadania** w `AgentsActivityView.tsx` (`36/36` testów) #agenci #backend #ux
- [x] **Odporność na `502` z Gemini i Force Sync na urządzeniu (`functions/` + `firmware/`):** dodano `callGeminiWithFallback` (`gemini-3.8-flash` -> `gemini-3-flash-preview` -> `gemini-3.5-flash-lite` -> `gemini-flash-lite-latest`, timeout `22–30 s`) we wszystkich serwisach + retry `commitMarkdownToVault` (`37/37` testów pass) oraz **Force Sync** w `firmware/src/main.cpp` pod długim przytrzymaniem `BOOT` (`~2.5 s`) i krótkim `PWR` na ekranie `Error` #stabilnosc #backend #firmware
- [x] **Sygnał dźwiękowy `beep` ES8311 (`firmware/`):** odtworzenie krótkiego sygnału dźwiękowego przez kodek ES8311 + wzmacniacz NS4150B (`DOUT=45`, `PA_CTRL=46`) po zakończeniu nagrania (full-duplex I²S TX+RX w `audio_recorder.cpp`, dwutonowy sygnał potwierdzenia i krótki ton anulowania z miękkim wyciszeniem przeciw trzaskom, komenda diagnostyczna `b`; sflashowano na `COM5`, zweryfikowano `Beep played: OK` i nagrywanie mikrofonu `65580 B`, `peak=668`, `rms=147`) #firmware #ux
- [x] **Pełna synchronizacja zamknięć (Wiki + Google Tasks + Google Calendar), rozdział Kalendarz vs Todo oraz blokada uśpienia przy USB (`functions/` + `firmware/`):** rozszerzono `googleWorkspace.ts` (`completeTask`, `deleteTask`, `listCalendarEvents`, `deleteCalendarEvent`), `taskReconciler.ts`, `inboxOrganizer.ts` i `POST /api/tasks/toggle` o pełne domykanie zadań w Google Tasks i usuwanie nieaktualnych przypomnień z Google Calendar (z zachowaniem przyszłych wizyt) oraz czytnik treści stron tematycznych; wymuszono ścisły podział **ALBO Kalendarz, ALBO Todo** w `planningAgent.ts` (`deduplicateTasksAgainstCalendarEvents`) / `inboxOrganizer.ts` / `gemini.ts`; zablokowano `deep_sleep` przy podpiętym hoście USB (`usb_serial_jtag_is_connected()`, `usbHost=1` na `COM5`). Testy `40/40`, wdrożono Firebase i wyczyszczono zaległe wpisy Toyoty na żywo #agenci #backend #firmware #ux
- [x] **Cykliczni agenci `onSchedule` (`functions/` + `web/`):** okresowy Kurator „Ogrodnik” (`weeklyGardener`, niedziela 04:00 `Europe/Warsaw` + `POST /api/agents/gardener`) oraz Przegląd Tygodniowy (`weeklyReview`, niedziela 19:00 `Europe/Warsaw` -> `wiki/dziennik/tydzien-YYYY-Www.md` + `POST /api/agents/weekly-review`) wraz z przyciskami ręcznego wywołania w `AgentsActivityView.tsx` (`29/29` testy + wdrożono w Firebase) #agenci #backend #webapp
- [x] **Odrzucanie pustych nagrań z Voicenotes (`functions/`):** dwuetapowe filtrowanie ciszy PCM16 WAV i beztreściowych transkrypcji w `POST /api/capture` (`gemini.ts` + `app.ts`, zwraca `200 discarded: true` bez commitu) oraz w `inboxOrganizer.ts` (`detectEmptyInboxNote` + intent `discard` usuwający plik z `raw/inbox/` bez wpisów w `wiki/` i `wiki/log.md`); zweryfikowane testami (`43/43`) i wdrożone w Firebase #agenci #backend #stabilnosc
- [x] **Przycisk dodawania nowego tagu i wybór kategorii w `web/` (`web/` + `functions/`):** dodano przycisk `+ Nowy tag` (z normalizacją polskich znaków i trwałym zapisem w `localStorage`) oraz wybór opcjonalnej kategorii PARA w formularzu Quick Capture (`TasksView.tsx`, `api.ts`), obsługę `category:` w `markdown.ts` + `app.ts` i zachowanie tagów użytkownika w `inboxOrganizer.ts` (`web` build OK, `43/43` testy) #webapp #ux
- [x] **Świeży sync obu repozytoriów przy wznowieniu (`AGENTS.md`, `SKILL.md`, `vault-overview.mjs`):** dodano obowiązkowy `git fetch` / `git pull --ff-only` dla `foxienews` przed wznowieniem oraz rozszerzono `npm run vault:overview` o ostatnie 8 commitów `obsydianandwiki` i top 8 ostatnio zaktualizowanych stron `wiki/` #workflow #obsidian
- [x] **Redesign architektury UX aplikacji webowej (`web/` + `functions/`):** nowy ekran startowy **Dziś / Co nowego** (feed zmian z badge `NOWE` + Google Calendar 7 dni + szybki zapis), zakładka **Kalendarz** (siatka miesięczna + dzień łączący Google Calendar, `@due` i Dziennik + agenda 14 dni), **Baza wiedzy** z własnymi kategoriami/tematami (`+ Nowa kategoria / temat` przez `POST /api/wiki/create`), domyślnym sortowaniem `Ostatnie` (`updatedAt`) i zadaniami w kontekście, globalne `Ctrl+K` (`CommandPalette.tsx`) oraz `GET /api/calendar/upcoming` (`46/46` testów, `web` build OK, wdrożono w Firebase) #webapp #ux #kalendarz
- [ ] **Cotygodniowy mailing z podsumowaniem w Foxie Notes (`functions/`):** responsywny szablon HTML z liskiem spójny z aplikacją oraz wysyłka w każdą niedzielę po południu (do wyboru kanał: Gmail API lub Resend/SMTP) #backend #newsletter #ux
- [ ] **Pomysł `[[pomysly/agent-ai-dla-developera]]`:** zaprojektować architekturę agenta deweloperskiego z podziałem na zadania autonomiczne oraz wymagające akceptacji (approval HITL) #pomysl #agenci
