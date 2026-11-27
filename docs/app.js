import { supabaseUrl, supabaseKey } from "./config.js";

const get = (id) => document.getElementById(id);
const authForm = get("auth-form");
const listForm = get("list-form");
const filmForm = get("film-form");
const draw = get("draw");
const labels = { queued: "В очереди", started: "Начат", watched: "Просмотрено" };
let client;
let user;
let lists = [];
let activeId;
let selectedFilm;
let registering = false;
let busy = false;
let revision = 0;

function notice(message = "") {
  get("notice").textContent = message;
  get("notice").hidden = !message;
}

function element(tag, content, className) {
  const node = document.createElement(tag);
  node.textContent = content;
  if (className) node.className = className;
  return node;
}

function button(content, className, handler) {
  const node = element("button", content, className);
  node.type = "button";
  node.disabled = busy;
  node.addEventListener("click", handler);
  return node;
}

function render() {
  const active = lists.find((list) => list.id === activeId);
  get("lists").replaceChildren(...lists.map((list) => {
    const node = button(list.name, "list-link", () => {
      activeId = list.id;
      selectedFilm = null;
      const index = lists.indexOf(list);
      render();
      get("lists").children[index]?.focus();
    });
    node.setAttribute("aria-current", list.id === activeId ? "true" : "false");
    return node;
  }));
  get("list-title").textContent = active?.name ?? "Выберите список";
  get("list-owner").textContent = active ? `Список создал(а) ${active.owner}` : "";
  draw.hidden = filmForm.hidden = !active;
  draw.disabled = busy || !active?.films.some((film) => film.status === "queued");
  for (const form of [listForm, filmForm]) {
    form.querySelector("button").disabled = busy;
  }

  get("selection").hidden = !selectedFilm;
  get("selection").textContent = selectedFilm ? `Случайный выбор — «${selectedFilm}»` : "";
  get("empty").textContent = active
    ? (active.films.length ? "" : "Пока здесь пусто. Добавьте первый фильм.")
    : "Создайте список, чтобы начать.";
  get("films").replaceChildren(...(active?.films ?? []).map((film) => {
    const row = element("li", "", "film");
    const info = element("div", "", "film-info");
    info.append(element("h3", film.title), element("p", `Добавил(а) ${film.author}`, "muted"));
    const actions = element("div", "", "film-actions");
    const status = element("select", "", `status ${film.status}`);
    status.disabled = busy;
    status.setAttribute("aria-label", `Статус фильма «${film.title}»`);
    for (const [value, label] of Object.entries(labels)) {
      const option = element("option", label);
      option.value = value;
      status.append(option);
    }
    status.value = film.status;
    status.addEventListener("change", async () => {
      await change(status.value, active.id, film.key);
      if (activeId === active.id && document.activeElement === document.body) {
        const index = lists.find((list) => list.id === active.id)?.films.findIndex(({ key }) => key === film.key);
        get("films").children[index]?.querySelector("select")?.focus();
      }
    });
    const remove = button("Удалить", "quiet remove-film", () => change("remove", active.id, film.key));
    remove.setAttribute("aria-label", `Удалить «${film.title}» из списка`);
    actions.append(status, remove);
    row.append(info, actions);
    return row;
  }));
}

async function refresh() {
  const request = ++revision;
  const { data, error } = await client.rpc("film_lister_snapshot");
  if (!user || request !== revision) return;
  if (error) {
    notice(error.message);
    return;
  }
  if (JSON.stringify(data) === JSON.stringify(lists) && lists.some((list) => list.id === activeId)) return;
  lists = data;
  if (!lists.some((list) => list.id === activeId)) activeId = lists[0]?.id;
  render();
}

async function change(action, listId, value = "", form) {
  if (busy || !user) return;
  const actor = user.id;
  busy = true;
  revision++;
  notice();
  render();
  try {
    const { data, error } = await client.rpc("film_lister_change", { action, list_id: listId, value });
    if (user?.id !== actor) return;
    if (error) throw error;
    form?.reset();
    if (action === "create") {
      activeId = data;
      selectedFilm = null;
    }
    if (action === "draw") {
      selectedFilm = data;
      if (!data) notice("В этом списке больше нет фильмов в очереди.");
    }
    if (action === "remove" && data === selectedFilm) selectedFilm = null;
    await refresh();
  } catch (error) {
    if (user?.id === actor) notice(error.message);
  } finally {
    busy = false;
    render();
  }
}

function setSession(session) {
  const nextUser = session?.user ?? null;
  if (user !== undefined && nextUser?.id === user?.id) return;
  user = nextUser;
  revision++;
  lists = [];
  activeId = selectedFilm = null;
  listForm.reset();
  filmForm.reset();
  get("auth").hidden = Boolean(user);
  get("account").hidden = get("workspace").hidden = !user;
  get("account-name").textContent = user?.user_metadata?.display_name || user?.email?.split("@")[0] || "";
  notice();
  render();
  if (user) void refresh();
}

get("auth-toggle").addEventListener("click", () => {
  registering = !registering;
  get("name-field").hidden = !registering;
  authForm.elements.name.required = registering;
  authForm.elements.password.minLength = registering ? 8 : 0;
  authForm.elements.password.autocomplete = registering ? "new-password" : "current-password";
  get("auth-submit").textContent = registering ? "Зарегистрироваться" : "Войти";
  get("auth-toggle").textContent = registering ? "У меня уже есть аккаунт" : "Создать аккаунт";
});

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = get("auth-submit");
  if (submit.disabled) return;
  const { email, password, name } = Object.fromEntries(new FormData(authForm));
  if (registering && !name.trim()) {
    notice("Введите ваше имя.");
    return;
  }
  const signup = registering;
  submit.disabled = get("auth-toggle").disabled = true;
  notice();
  try {
    const { data, error } = signup
      ? await client.auth.signUp({ email, password, options: { data: { display_name: name.trim() } } })
      : await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    authForm.reset();
    if (signup && !data.session) notice("Проверьте почту и подтвердите регистрацию.");
  } catch (error) {
    notice(error.message);
  } finally {
    submit.disabled = get("auth-toggle").disabled = false;
  }
});

get("logout").addEventListener("click", async () => {
  const { error } = await client.auth.signOut({ scope: "local" });
  if (error) notice(error.message);
});
listForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void change("create", null, listForm.elements.title.value, listForm);
});
filmForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void change("add", activeId, filmForm.elements.title.value, filmForm);
});
draw.addEventListener("click", () => change("draw", activeId));

async function init() {
  if (!supabaseUrl || !supabaseKey) {
    notice("Подключите Supabase в файле config.js, чтобы открыть списки.");
    return;
  }
  notice("Подключаемся…");
  try {
    const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/+esm");
    client = createClient(supabaseUrl, supabaseKey);
    client.auth.onAuthStateChange((_event, session) => {
      setTimeout(() => setSession(session), 0);
    });
    const sync = () => {
      if (user && !busy && !document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", sync);
    setInterval(sync, 10000);
  } catch (error) {
    notice(`Не удалось подключиться. ${error.message}`);
  }
}

void init();
