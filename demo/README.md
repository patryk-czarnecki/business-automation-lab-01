# Interaktywne demo zamówień

Demo pokazuje sklep, centrum automatyzacji i symulowany magazyn. Każdy scenariusz wysyła żądania do API Lab #1. Historia prób i potwierdzenie magazynu pochodzą z bazy PostgreSQL. Zamówienia zawierają wyłącznie dane przykładowe.

## Uruchomienie lokalne z Docker Compose

Potrzebujesz Docker Engine z Compose v2, wolnego portu 4173 i dostępu do rejestrów używanych podczas budowania obrazu. Uruchom polecenia z katalogu repozytorium.

1. Skopiuj `.env.demo.example` do `.env.demo`, jeśli plik jeszcze nie istnieje. Ustaw `DEMO_DB_PASSWORD` i `ORDER_API_KEY` na dwie różne, losowe wartości w zapisie szesnastkowym. Na Linuksie lub macOS możesz wygenerować każdą wartość poleceniem `openssl rand -hex 32`. Zachowaj plik lokalnie.
2. Zbuduj obraz i uruchom usługi.

   ```sh
   docker compose --env-file .env.demo -f compose.demo.yaml build migrate
   docker compose --env-file .env.demo -f compose.demo.yaml up -d --wait
   docker compose --env-file .env.demo -f compose.demo.yaml ps
   ```

3. Otwórz `http://127.0.0.1:4173`.

Demo jest wspierane wyłącznie w tym zestawie Docker Compose. Projekt `business-lab-demo` używa osobnego wolumenu `demo_data` i bazy `business_lab_demo`. Migracje wykonują się przed startem demo. Bramka, API i worker korzystają z jednego połączenia konfiguracyjnego PostgreSQL w tym samym procesie. Bramka wywołuje wewnętrzne API przez HTTP na porcie zwrotnym wybranym przy starcie. Jedynym portem opublikowanym na hoście jest port interfejsu. Wartości `DEMO_API_URL` i `DEMO_DATABASE_URL` z wcześniejszej instrukcji nie są już obsługiwane.

Bramka przyjmuje żądania z nagłówkiem `Host` wskazującym na `localhost`, `127.0.0.1` lub `[::1]`, również z portem. W przeglądarce użyj takiego adresu także podczas pokazu przez tunel SSH.

### Kolejna prezentacja i zatrzymanie

Kliknij **Nowa prezentacja**, aby rozpocząć z nowym identyfikatorem. Zamówienia z poprzednich prezentacji pozostają w bazie. Każdy scenariusz ma jedno zamówienie w ramach prezentacji. Ponowienie zgłoszenia używa tego samego identyfikatora, a scenariusz duplikatu wysyła ten sam zakup dwukrotnie i pokazuje faktyczne potwierdzenie deduplikacji.

| Scenariusz | Oczekiwany przebieg |
| --- | --- |
| Poprawne zamówienie | Jedna udana próba i jedno potwierdzenie magazynu. |
| Duplikat | Dwa żądania sklepu zwracają jedno zamówienie. Magazyn przyjmuje je raz. |
| Chwilowa awaria | Pierwsza próba zgłasza błąd. Worker podejmuje próbę po upływie ustawionego terminu, zwykle po około 30–40 sekundach. Zostaw aplikację uruchomioną podczas pokazu. |
| Trwała awaria | Zamówienie pozostaje odrzucone i widoczne jako wymagające uwagi. Termin kolejnej próby jest pusty. |

Zatrzymaj usługi, zachowując dane w wolumenie:

```sh
docker compose --env-file .env.demo -f compose.demo.yaml down
```

### Prywatny serwer Ubuntu

Na serwerze z Docker Engine użyj tych samych poleceń. Uruchamiaj po jednej instancji backendu i workera. Port pozostaje dostępny tylko na `127.0.0.1` serwera. Na komputerze prezentera otwórz tunel SSH i pozostaw go aktywnego podczas pokazu:

```sh
ssh -N -L 4173:127.0.0.1:4173 konto@prywatny-serwer
```

Otwórz lokalnie `http://127.0.0.1:4173`. Tunel jest granicą dostępu do demo. Bramka jest przeznaczona do pokazu w prywatnym środowisku.

### Testy

`npm test` zawiera testy istniejącego API i bramki demo na bazie testowej. Test chwilowej awarii ustawia termin próby w przeszłości w bazie testowej i uruchamia właściwego workera. Osobny job GitHub Actions buduje zestaw Compose i przechodzi scenariusz poprawnego zamówienia przez HTTP.
