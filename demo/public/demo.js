const descriptions = {
  success: "Sklep przekazuje zamówienie, a magazyn potwierdza jego przyjęcie.",
  duplicate: "Sklep zgłasza ten sam zakup dwa razy. Centrum obsługuje jedno zamówienie.",
  retry: "Magazyn chwilowo odrzuca wysyłkę. Centrum samo podejmuje następną próbę.",
  failure: "Magazyn odrzuca wysyłkę trwale. Zespół widzi sprawę do sprawdzenia.",
};

const $ = id => document.getElementById(id);
const scenarioButtons = [...document.querySelectorAll("[data-scenario]")];
const storageKey = "business-lab-presentation";
let presentation;
try {
  presentation = JSON.parse(sessionStorage.getItem(storageKey)) || null;
} catch {
  presentation = null;
}
let selected = "success";
let running = false;
let timer;
let screenVersion = 0;
let lastHistory;
const time = new Intl.DateTimeFormat("pl-PL", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

async function api(path, method = "GET") {
  const response = await fetch("/demo-api" + path, {
    method,
    headers: method === "POST" ? { "X-Demo-Action": "1" } : {},
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}

const pathFor = scenario => `/presentations/${presentation.id}/orders/${scenario}`;
const save = () => sessionStorage.setItem(storageKey, JSON.stringify(presentation));

function notice(message = "", error = false) {
  $("notice").textContent = message;
  $("notice").hidden = !message;
  $("notice").classList.toggle("error", error);
}

function chip(id, label, style) {
  $(id).textContent = label;
  $(id).className = ["chip", style].filter(Boolean).join(" ");
}

function addRow({ timestamp, origin, text }) {
  const row = document.createElement("li");
  const clock = document.createElement("time");
  clock.dateTime = timestamp;
  clock.textContent = time.format(new Date(timestamp));
  const source = document.createElement("span");
  source.className = "event-source";
  source.textContent = origin;
  const copy = document.createElement("span");
  copy.className = "event-copy";
  copy.textContent = text;
  row.append(clock, source, copy);
  return row;
}

function renderHistory(snapshot, receipts) {
  const events = [];
  if (snapshot) {
    const { order, attempts, acceptance } = snapshot;
    events.push({ timestamp: order.createdAt, origin: "Sklep", text: "Zapisano zamówienie." });
    if (receipts?.length === 2) {
      events.push({ timestamp: receipts[1].observedAt, origin: "Sklep", text: "Powtórne zgłoszenie wskazało to samo zamówienie." });
    }
    attempts.forEach((attempt, index) => {
      events.push({
        timestamp: attempt.startedAt,
        origin: "Automatyzacja",
        text: index === 0 ? "Rozpoczęto wysyłkę." : "Worker ponowił wysyłkę.",
      });
      if (attempt.finishedAt) {
        events.push({
          timestamp: attempt.finishedAt,
          origin: "Automatyzacja",
          text: attempt.status === "SUCCEEDED" ? "Zakończono obsługę zamówienia." : "Próba zakończyła się błędem.",
        });
      }
    });
    if (acceptance) {
      events.push({ timestamp: acceptance.acceptedAt, origin: "Magazyn", text: "Potwierdzono przyjęcie zamówienia." });
    }
  }
  events.sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  const history = JSON.stringify(events);
  if (lastHistory === history) return;
  lastHistory = history;
  $("event-list").replaceChildren(...events.map(addRow));
  $("events-empty").hidden = events.length > 0;
  $("event-count").textContent = events.length === 1 ? "1 zdarzenie" : `Liczba zdarzeń: ${events.length}`;
}

function render(snapshot) {
  const { order, acceptance } = snapshot || {};
  const receipts = presentation?.receipts?.[selected];
  const duplicate = receipts?.length === 2;
  const waiting = order?.status === "FAILED" && order.nextRetryAt;
  const failed = order?.status === "FAILED" && !order.nextRetryAt;
  const automation = order?.status === "COMPLETED" ? ["Zakończone", "ok"]
    : waiting ? ["Zaplanowano ponowienie", "wait"]
    : failed ? ["Wymaga uwagi", "bad"]
    : order?.status === "PROCESSING" ? ["W trakcie", "wait"]
    : order ? ["Do wysłania", "wait"] : ["Oczekuje"];

  chip("shop-state", order ? "Zapisano" : "Oczekuje", order ? "ok" : "");
  chip("automation-state", ...automation);
  chip("partner-state", acceptance ? "Przyjęto" : failed ? "Odrzucono" : waiting ? "Chwilowy błąd" : "Oczekuje",
    acceptance ? "ok" : failed ? "bad" : waiting ? "wait" : "");
  $("shop-detail").textContent = order
    ? `Zamówienie #${order.id}${duplicate ? " · duplikat rozpoznany" : ""}` : "1 szt. · fikcyjny zakup";
  $("order-status").textContent = order ? automation[0] : "Oczekuje na zamówienie";
  $("retry-detail").textContent = waiting ? `Następna próba od ${time.format(new Date(order.nextRetryAt))}`
    : failed ? "Automatyzacja zakończyła próby. Sprawdź zamówienie."
    : order?.status === "PROCESSING" ? "Czekamy na potwierdzenie magazynu."
    : order ? `Liczba prób: ${snapshot.attempts.length}` : "Tutaj zobaczysz postęp obsługi.";
  $("partner-detail").textContent = acceptance ? "Zamówienie przyjęte"
    : failed ? "Zamówienie odrzucone" : waiting ? "Czeka na ponowienie" : "Oczekuje na przekazanie";
  $("partner-reference").textContent = acceptance?.externalReference || "";
  $("run").firstChild.textContent = order ? "Ponów zgłoszenie " : "Uruchom scenariusz ";
  renderHistory(snapshot, receipts);
}

function cancelPolling() {
  clearTimeout(timer);
  return ++screenVersion;
}

function follow(snapshot, version) {
  if (snapshot?.order.status === "PROCESSING" ||
      (snapshot?.order.status === "FAILED" && snapshot.order.nextRetryAt)) {
    timer = setTimeout(() => refresh(version), 1800);
  }
}

async function refresh(version) {
  if (!presentation) return;
  try {
    const snapshot = await api(pathFor(selected));
    if (version !== screenVersion) return;
    notice();
    render(snapshot);
    follow(snapshot, version);
  } catch {
    if (version !== screenVersion) return;
    notice("Nie udało się odczytać statusu. Ponawiamy sprawdzenie.", true);
    timer = setTimeout(() => refresh(version), 3500);
  }
}

function selectScenario(scenario) {
  const version = cancelPolling();
  selected = scenario;
  scenarioButtons.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.scenario === scenario)));
  $("scenario-description").textContent = descriptions[scenario];
  notice();
  render(null);
  void refresh(version);
}

function setBusy(value) {
  running = value;
  [$("run"), $("reset"), ...scenarioButtons].forEach(button => { button.disabled = value; });
}

async function newPresentation() {
  const { id } = await api("/presentations", "POST");
  presentation = { id, receipts: {} };
  save();
}

$("run").addEventListener("click", async () => {
  if (running) return;
  const version = cancelPolling();
  setBusy(true);
  notice("Trwa przekazywanie zamówienia…");
  try {
    if (!presentation) await newPresentation();
    const snapshot = await api(pathFor(selected), "POST");
    presentation.receipts[selected] = snapshot.receipts;
    save();
    render(snapshot);
    notice();
    follow(snapshot, version);
  } catch (error) {
    notice(error.message || "Nie udało się uruchomić scenariusza.", true);
    timer = setTimeout(() => refresh(version), 2500);
  } finally {
    setBusy(false);
  }
});
$("reset").addEventListener("click", async () => {
  setBusy(true);
  const version = cancelPolling();
  try {
    await newPresentation();
    selectScenario("success");
    notice("Gotowe. Możesz rozpocząć nową prezentację.");
  } catch {
    notice("Nie udało się rozpocząć prezentacji.", true);
    timer = setTimeout(() => refresh(version), 2500);
  } finally {
    setBusy(false);
  }
});
scenarioButtons.forEach(button => button.addEventListener("click", () => selectScenario(button.dataset.scenario)));
selectScenario(selected);
