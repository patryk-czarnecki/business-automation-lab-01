# Business Automation Lab #1

Laboratorium API zamówień: Express, Prisma i PostgreSQL. Integracja z systemem
zewnętrznym jest symulowana. Projekt nie jest jeszcze gotowy do publicznego
wdrożenia produkcyjnego (m.in. brak autoryzacji).

## Wymagania

- Node.js **24.22.1** (plik `.nvmrc`; testowana linia 24), npm 11.
  Node wykonuje TypeScript wygenerowanego klienta Prisma bez dodatkowego builda.
- Docker Engine z Docker Compose v2, wolne porty 55432 (baza) i 3000 (API).
- Dostęp do registry.npmjs.org, binaries.prisma.sh i rejestru Docker.

## Pobranie projektu i przełączenie na gałąź PR #1

Polecenia działają w PowerShellu oraz w terminalu Linuxa i macOS.
Jeśli masz już klon, przejdź do jego katalogu i zacznij od `git fetch`.

```text
git clone https://github.com/patryk-czarnecki/business-automation-lab-01.git
cd business-automation-lab-01
git fetch origin fix/a09-a10-tests-setup
git switch -c fix/a09-a10-tests-setup FETCH_HEAD
```

Przed scaleniem PR #1 pracuj na tej gałęzi. Jeśli istnieje już lokalnie,
po `git fetch` użyj `git switch fix/a09-a10-tests-setup` i
`git merge --ff-only FETCH_HEAD`, aby pobrać aktualizacje gałęzi bez tworzenia
commita scalającego. Stan sprawdzisz poleceniem `git status --short --branch`.

## Sprawdzenie bazy przed migracją

**Przed uruchomieniem migracji sprawdź docelową bazę.** Przejrzyj istniejący
`.env` i wartości `DATABASE_URL` oraz `SHADOW_DATABASE_URL` w swojej powłoce.
Zmienne ustawione w środowisku mają pierwszeństwo przed wartościami z `.env`.
Dla standardowej konfiguracji `DATABASE_URL` powinien wskazywać na lokalną bazę
`business_lab` pod adresem `127.0.0.1:55432`, zgodnie z `.env.example`.
W razie rozbieżności zatrzymaj się i popraw ustawienia przed migracją.
Jeśli używasz `db:dev` z ręcznie ustawionym `SHADOW_DATABASE_URL`, sprawdź,
czy wskazuje na odrębną, pustą bazę lokalną. Nie uruchamiaj migracji na bazie
produkcyjnej ani na bazie zawierającej ważne dane.

## Uruchomienie na Windows (PowerShell)

W katalogu projektu sprawdź wersje i ścieżkę do Node.js.

```powershell
Get-Content .nvmrc
Get-Command node.exe -ErrorAction SilentlyContinue
node --version
npm.cmd --version
```

Projekt wymaga Node.js od **24.22.1** do wersji poniżej 25 oraz npm 11.
Jeśli Node.js brakuje albo wersja jest poza tym zakresem, pobierz oficjalny
instalator Windows (.msi) dla wersji wskazanej w `.nvmrc` i uruchom go.
Potem otwórz nowe okno PowerShell i ponownie sprawdź wersje. Jeśli nadal
wyświetla się stara wersja, sprawdź ścieżkę poleceniem `Get-Command node.exe -All`.
Polecenia poniżej używają `npm.cmd`, który działa także przy blokadzie skryptów
PowerShell obejmującej `npm.ps1`. [Oficjalne wydania Node.js](https://nodejs.org/en/download/archive)

Uruchom Docker Desktop z kontenerami linuksowymi i poczekaj na gotowość
silnika. Następnie uruchom PostgreSQL przez Docker Compose.

```powershell
docker info
docker compose version
npm.cmd ci
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
npm.cmd run db:up
docker compose ps
```

Przed migracją przejrzyj wartości lokalnie. Mogą zawierać hasła.

```powershell
Get-Content -LiteralPath .env
$env:DATABASE_URL
$env:SHADOW_DATABASE_URL
```

Po potwierdzeniu adresu bazy wykonaj migrację i uruchom API.

```powershell
npm.cmd run prisma:generate
npm.cmd run db:migrate
npm.cmd run db:status
npm.cmd start
```

W drugim oknie PowerShell sprawdź API. Użyj ID zwróconego przez żądanie
tworzące zamówienie.

```powershell
Invoke-RestMethod -Uri 'http://localhost:3000/health'
Invoke-RestMethod -Uri 'http://localhost:3000/api/orders'
$body = @{
    externalId = 'DEMO-' + [guid]::NewGuid().ToString('N')
    customerName = 'Example Company'
    customerEmail = 'demo@example.com'
    amount = 12.34
    currency = 'PLN'
} | ConvertTo-Json
$result = Invoke-RestMethod -Method Post -Uri 'http://localhost:3000/api/orders' -ContentType 'application/json' -Body $body
$result.order
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/api/orders/$($result.order.id)/process"
```

Testy uruchom w katalogu projektu przy działającym Docker Desktop.
Runner sam uruchamia serwer testowy. Do testów integracyjnych sprawdź również,
czy ewentualne `$env:TEST_DATABASE_URL` wskazuje na lokalny PostgreSQL.

```powershell
npm.cmd run db:up
npm.cmd test
# Osobno
npm.cmd run test:unit
npm.cmd run test:integration
```

## Uruchomienie na Linuxie i macOS

W katalogu projektu sprawdź `node --version` i `npm --version`.
Jeśli używasz `nvm`, uruchom `nvm install` i `nvm use`. W przeciwnym
razie zainstaluj wersję z `.nvmrc` z oficjalnych wydań Node.js i ponownie
sprawdź wersje. Uruchom Docker Engine lub Docker Desktop.

```sh
npm ci
if [ ! -e .env ]; then cp .env.example .env; fi
npm run db:up
```

Przejrzyj `.env` oraz wartości `DATABASE_URL` i `SHADOW_DATABASE_URL`
w powłoce. Po potwierdzeniu adresu bazy uruchom migrację i API.

```sh
npm run prisma:generate
npm run db:migrate
npm run db:status
npm start
```

Compose tworzy bazę `business_lab` i wystawia PostgreSQL tylko na
`127.0.0.1:55432`. `db:up` czeka na gotowość PostgreSQL, a `db:migrate`
nakłada zapisane migracje. Proces API działa na pierwszym planie.
Do pracy z automatycznym restartem użyj `npm run dev` (`npm.cmd run dev`
w PowerShellu).

W drugim terminalu:

```sh
curl --fail http://localhost:3000/health
curl --fail http://localhost:3000/api/orders
curl --fail -X POST http://localhost:3000/api/orders \
  -H 'Content-Type: application/json' \
  -d '{"externalId":"DEMO-001","customerName":"Example Company","customerEmail":"demo@example.com","amount":12.34,"currency":"PLN"}'
```

Oczekiwane: health zwraca `{"status":"ok"}`, lista początkowo `{"orders":[]}`,
utworzenie zwraca 201 i zamówienie `RECEIVED`. Z odpowiedzi skopiuj liczbowe `order.id`:

```sh
curl --fail -X POST http://localhost:3000/api/orders/1/process
```

Zastąp `1` rzeczywistym ID. Oczekiwane 200, stan `COMPLETED`.
Powtórzenie identycznego POST tworzącego zwraca 200 z istniejącym zamówieniem;
ten sam externalId z innymi danymi zwraca 409.

Symulator: externalId kończące się `-FAIL` daje trwały błąd; `-RETRY` daje
pierwszy błąd tymczasowy. Pierwsze przetworzenie trzeba uruchomić endpointem.
Worker co 10 s sprawdza zaległe ponowienia: opóźnienia polityki to 30 i 120 s.
Pamięć symulatora resetuje się wraz z procesem. Health potwierdza działanie HTTP,
nie gotowość bazy. Więcej ręcznych przykładów: `requests/orders.http`.

## Testy i CI

W terminalu Linuxa i macOS, z katalogu projektu. Polecenia dla PowerShella
są w sekcji Windows.

```sh
npm run db:up
npm test
# Osobno:
npm run test:unit
npm run test:integration
```

Używamy wbudowanego `node:test`, `assert` i `fetch`, bez dodatkowego frameworka.
Testy jednostkowe sprawdzają walidację, politykę retry i symulator.
Integracyjne uruchamiają prawdziwy serwer HTTP i PostgreSQL: zapis/odczyt,
deduplikację i konflikt, błędne dane/ID, równoległe przetwarzanie, trwały błąd,
terminy retry oraz współbieżne cykle workera. Sprawdzają również rekordy prób
w bazie, nie tylko odpowiedzi HTTP. Nie dowodzą efektów w prawdziwym ERP ani
poprawności wszystkich przeplotów wielu procesów.

Runner ignoruje aplikacyjny `DATABASE_URL` i nie ładuje `.env` do wyboru bazy.
Domyślne połączenie administracyjne to
`postgresql://lab:lab@127.0.0.1:55432/postgres`.
Każdy przebieg tworzy losową bazę `lab_test_<uuid>`, generuje klienta, nakłada
wszystkie migracje i usuwa tę bazę w `finally`, także po nieudanych testach.
Nie czyści bazy developerskiej. Konto lokalne musi mieć uprawnienie CREATEDB.
Dla innego lokalnego portu ustaw w powłoce `TEST_DATABASE_URL`; adresy zdalne
i parametry URL są odrzucane. Nie używaj tunelu do prywatnej bazy.
Nagłe SIGKILL może pozostawić bazę testową — usuń wtedy wyłącznie bazę
`lab_test_...` należącą do zakończonego przebiegu.

CI w `.github/workflows/ci.yml` działa na push i pull request: Node z .nvmrc,
`npm ci`, PostgreSQL 17 i `npm test`. Błędy testów blokują job.
`npm audit --omit=dev` jest raportem doradczym (nie blokuje job), ponieważ
aktualizacje zależności z audytu należą do kolejnego etapu. Wymaganie zielonego
CI przed scaleniem trzeba włączyć osobno w regułach ochrony gałęzi GitHub.

## Prisma i codzienna praca

- `npm run prisma:generate` — generacja klienta, bez wymaganej bazy/shadow.
- `npm run db:migrate` — wdrożenie istniejących migracji, wymaga DATABASE_URL.
- `npm run db:status` — stan migracji.
- `npm run db:dev -- --name nazwa_zmiany` — tworzenie migracji podczas rozwoju.
  Lokalne konto Compose może tworzyć bazę shadow automatycznie.
  Jeżeli ustawiasz SHADOW_DATABASE_URL ręcznie, utwórz **odrębną, pustą bazę**
  (np. `docker compose exec postgres createdb -U lab business_lab_shadow`).
  Prisma może czyścić shadow; nigdy nie wskazuj tam bazy z ważnymi danymi.
  Shadow nie jest wymagane przez generate ani deploy.
- `npm run db:down` — zatrzymanie bazy, zachowuje wolumen z danymi.
- Ctrl+C zatrzymuje API. Pełne graceful shutdown jest poza tym etapem.

Po zmianie schematu generuj klienta ponownie. Katalog `generated/prisma`,
`node_modules` i `.env` są ignorowane przez Git. Nie ma osobnego kroku build.

## Zakres etapu A09–A10

Dodano powtarzalny start, testy i CI, bez zmiany logiki biznesowej.
Pozostałe problemy audytu wymagają osobnych poprawek: m.in. odzyskiwanie
utkniętych prób, idempotencja rzeczywistego partnera, granice kwot/ID,
egzekwowanie limitów ręcznych retry, autoryzacja i podatności zależności.
Zielone testy opisują sprawdzone scenariusze i nie oznaczają naprawy tych luk.
