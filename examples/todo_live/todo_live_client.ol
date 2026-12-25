// The todo list's page, drawn as facts.
//
// The page below is a template: the compiler turns it into rules for node,
// text and attr facts, derived from this client's copy of the server's todos
// every tick. ol-dom.js makes the DOM match them and reports what the user
// clicks and submits; this program decides what that means. The properties
// are about what the page lets a user do, and are proved for every run.

// ---------- the protocol (checked against the server's at compile time) ----------

to server add(title: str).
to server toggle(id: int).
to server remove(id: int).
to server clear_done().

// The server's todos, kept exactly in sync (theories/Replica.v), and their
// key, which `ol check` makes sure the server proves.
shared todo(id: int, title: str, done: bool)
key todo(id).

// ---------- what the page lets a user do: proved for every run ----------

// Only a real title is ever sent, and only todos that exist are toggled or
// removed (whatever the page reports clicking).
always add(rid, t) => t != "" && len(t) <= 200.
always toggle(rid, id) => todo(id: id, ..).
always remove(rid, id) => todo(id: id, ..).

// Every todo is on the page. (The page's own keys are proved too: one element
// per name and key, one text per element, one value per attribute.)
answers todo(id) by node(key).

// ---------- the page ----------

// Count facts directly; no intermediate list is needed. The empty case
// still has no aggregate fact, and is rendered explicitly below.
view open_count(n: int)
open_count(count()) :- todo(done: false, ..).

// A part keeps the row's rendering beside its parameters. It expands to the
// same page facts; the page and protocol properties still have to prove.
part todo-row(i: int, t: str, d: bool) {
  <li #row[i] class={if d then "done" else "open"}>
    <button #check[i] class="check" aria-label={if d then "Mark as open" else "Mark as done"}>
      {if d then "✓" else ""}
    </button>
    <span class="title">{t}</span>
    <button #del[i] class="del" aria-label="Delete">×</button>
  </li>
}

page {
  <main>
    <h1>todo</h1>
    <p class="sub">drawn from facts, by a program whose properties are proved</p>

    <form #new class="add">
      <input name="title" placeholder="What needs doing?" maxlength="200" autocomplete="off">
      <button>Add</button>
    </form>

    <ul>
      {for todo(i, t, d)}
        <todo-row i={i} t={t} d={d}/>
      {/for}
    </ul>

    <footer>
      <span>
        {for open_count(n)}{show(n)} open{/for}
        {for not open_count(_)}nothing open{/for}
      </span>
      <button #clear class="link">Clear done</button>
    </footer>
  </main>
}

// ---------- what the user does ----------

add(rid, t) :- submitted(rid, "new", 0), field(rid, "title", t), t != "", len(t) <= 200.
toggle(rid, i) :- click(rid, "check", i), todo(id: i, ..).
remove(rid, i) :- click(rid, "del", i), todo(id: i, ..).
clear_done(rid) :- click(rid, "clear", 0).
