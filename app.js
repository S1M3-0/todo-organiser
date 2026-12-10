(() => {
  'use strict';

  const STORAGE_KEY = 'todo-organiser.tasks.v1';
  const UI_KEY = 'todo-organiser.ui.v1';

  // ---------- State ----------
  /**
   * Task shape:
   * { id, title, details, startDate: 'YYYY-MM-DD'|'', deadline: 'YYYY-MM-DDTHH:mm'|'',
   *   createdAt: ISO, completedAt: ISO|null, subtasks: [{ id, title, done }] }
   */
  let tasks = load(STORAGE_KEY, []);
  const ui = Object.assign({ sort: 'deadline', showCompleted: true }, load(UI_KEY, {}));
  let openId = null;            // id of the task shown in the pop-out, if any
  const editing = new Set();    // task ids currently in edit mode
  let editingSubId = null;      // id of the subtask being edited, if any
  const SUB_PREVIEW_MAX = 4;    // subtask titles shown in a collapsed preview
  let compact = false;          // true when the list is too long for subtask previews

  function load(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveLocal() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
      localStorage.setItem(UI_KEY, JSON.stringify(ui));
    } catch { /* storage unavailable — app still works for this session */ }
  }

  // Every user change goes through save(): keep a local copy and tell the
  // sync module (sync.js) so it can push the change to the cloud.
  const changeListeners = [];
  function save() {
    pendingRemote = null; // a local edit wins over a not-yet-applied remote update
    saveLocal();
    for (const fn of changeListeners) fn(tasks);
  }
  let pendingRemote = null; // remote update held back while you're typing

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const findTask = id => tasks.find(t => t.id === id);

  // ---------- Date helpers ----------
  const fmtDate = d => d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const fmtDateTime = d => d.toLocaleString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const parseLocalDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };

  function deadlineStatus(task) {
    if (!task.deadline || task.completedAt) return null;
    const diff = new Date(task.deadline) - new Date();
    if (diff < 0) return 'overdue';
    if (diff < 24 * 3600 * 1000) return 'soon';
    return 'normal';
  }

  function relative(dateStr) {
    const diffMs = new Date(dateStr) - new Date();
    const abs = Math.abs(diffMs);
    const mins = Math.round(abs / 60000);
    const hours = Math.round(abs / 3600000);
    const days = Math.round(abs / 86400000);
    let s;
    if (mins < 60) s = `${mins} min`;
    else if (hours < 48) s = `${hours} h`;
    else s = `${days} days`;
    return diffMs < 0 ? `${s} overdue` : `in ${s}`;
  }

  // ---------- DOM refs ----------
  const $ = id => document.getElementById(id);
  const addForm = $('add-form');
  const newTitle = $('new-title');
  const addCard = $('add-card');
  const openAddBtn = $('open-add');
  const addingSub = new Set();  // task ids with the subtask input open
  const activeList = $('active-list');
  const completedList = $('completed-list');
  const tpl = $('task-template');

  // ---------- Add task ----------
  function showAddForm(show) {
    addCard.hidden = !show;
    openAddBtn.hidden = show;
    if (show) newTitle.focus();
    else {
      addForm.reset();
      // hidden fields can keep focus, which would look like "still typing" to sync
      if (addCard.contains(document.activeElement)) document.activeElement.blur();
    }
  }

  openAddBtn.addEventListener('click', () => showAddForm(true));
  $('cancel-add').addEventListener('click', () => showAddForm(false));
  addForm.addEventListener('keydown', e => { if (e.key === 'Escape') showAddForm(false); });

  addForm.addEventListener('submit', e => {
    e.preventDefault();
    const title = newTitle.value.trim();
    if (!title) return;
    tasks.push({
      id: uid(),
      title,
      details: $('new-details').value.trim(),
      startDate: $('new-start').value,
      deadline: $('new-deadline').value,
      createdAt: new Date().toISOString(),
      completedAt: null,
      subtasks: [],
    });
    showAddForm(false);
    save();
    render();
  });

  // ---------- Sort / completed toggle ----------
  const sortSel = $('sort');
  sortSel.value = ui.sort;
  sortSel.addEventListener('change', () => { ui.sort = sortSel.value; save(); render(); });

  const toggleCompleted = $('toggle-completed');
  toggleCompleted.addEventListener('click', () => {
    ui.showCompleted = !ui.showCompleted;
    save();
    render();
  });

  $('clear-completed').addEventListener('click', () => {
    tasks = tasks.filter(t => !t.completedAt);
    if (openId && !findTask(openId)) openId = null;
    save();
    render();
  });

  // ---------- Actions ----------
  function setCompleted(task, done) {
    task.completedAt = done ? new Date().toISOString() : null;
    if (done) editing.delete(task.id);
    save();
    render();
  }

  // A task with subtasks is done exactly when all its subtasks are done:
  // ticking the last one completes it, unticking one on a completed task reopens it.
  function syncWithSubtasks(task) {
    if (!task.subtasks.length) return;
    const allDone = task.subtasks.every(s => s.done);
    if (allDone && !task.completedAt) {
      task.completedAt = new Date().toISOString();
      editing.delete(task.id);
      addingSub.delete(task.id);
    } else if (!allDone && task.completedAt) {
      task.completedAt = null;
    }
  }

  function deleteTask(task) {
    tasks = tasks.filter(t => t.id !== task.id);
    if (openId === task.id) openId = null;
    editing.delete(task.id);
    addingSub.delete(task.id);
    save();
    render();
  }

  // ---------- Pop-out ----------
  const overlay = $('overlay');
  const modalList = $('modal-list');

  function openTask(task) {
    openId = task.id;
    render();
    overlay.querySelector('.expand-btn')?.focus();
  }

  function closeTask() {
    if (!openId) return;
    editing.delete(openId);
    addingSub.delete(openId);
    editingSubId = null;
    openId = null;
    render();
  }

  // Click on the dimmed backdrop (not the panel) closes it
  overlay.addEventListener('click', e => { if (e.target === overlay) closeTask(); });
  // Esc closes it — unless you're typing in a form (Esc there has its own meaning)
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && openId && !e.target.closest?.('form')) closeTask();
  });

  // ---------- Rendering ----------
  function sortActive(list) {
    const byCreated = (a, b) => b.createdAt.localeCompare(a.createdAt);
    if (ui.sort === 'title') return list.sort((a, b) => a.title.localeCompare(b.title));
    if (ui.sort === 'created') return list.sort(byCreated);
    // deadline: tasks with deadlines first (soonest first), then the rest newest first
    return list.sort((a, b) => {
      if (a.deadline && b.deadline) return a.deadline.localeCompare(b.deadline);
      if (a.deadline) return -1;
      if (b.deadline) return 1;
      return byCreated(a, b);
    });
  }

  function render() {
    const active = sortActive(tasks.filter(t => !t.completedAt));
    const completed = tasks.filter(t => t.completedAt)
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt));

    // Try the roomy layout first; if the task list then runs past the bottom of
    // the window, re-render compactly (subtask titles hidden from previews).
    const build = () => {
      activeList.replaceChildren(...active.map(t => renderTask(t)));
      completedList.replaceChildren(...completed.map(t => renderTask(t)));
    };
    compact = false;
    build();
    if (activeList.getBoundingClientRect().bottom > window.innerHeight + 1) {
      compact = true;
      build();
    }

    $('active-empty').hidden = active.length > 0;
    $('completed-empty').hidden = completed.length > 0;
    $('clear-completed').hidden = completed.length === 0;
    $('completed-count').textContent = completed.length ? `(${completed.length})` : '';
    toggleCompleted.setAttribute('aria-expanded', String(ui.showCompleted));
    $('completed-wrap').hidden = !ui.showCompleted;

    const overdue = active.filter(t => deadlineStatus(t) === 'overdue').length;
    const parts = [`${active.length} to do`, `${completed.length} completed`];
    if (overdue) parts.push(`${overdue} overdue`);
    $('summary').textContent = parts.join(' · ');

    // Pop-out for the open task
    const openTaskObj = openId && findTask(openId);
    if (!openTaskObj) openId = null;
    overlay.hidden = !openTaskObj;
    document.body.classList.toggle('modal-open', !!openTaskObj);
    modalList.replaceChildren(...(openTaskObj ? [renderTask(openTaskObj, true)] : []));
  }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node) node[k] = v;
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  function badge(text, cls = '') {
    return el('span', { class: `badge ${cls}`.trim(), textContent: text });
  }

  // inModal = true renders the full task for the pop-out; otherwise a list card
  function renderTask(task, inModal = false) {
    const li = tpl.content.firstElementChild.cloneNode(true);
    const isDone = !!task.completedAt;
    const isOpen = inModal;
    const status = deadlineStatus(task);

    li.dataset.id = task.id;
    li.classList.toggle('completed', isDone);
    li.classList.toggle('overdue', status === 'overdue');

    const check = li.querySelector('.task-check');
    check.checked = isDone;
    check.setAttribute('aria-label', isDone ? 'Mark as not done' : 'Mark as done');
    check.addEventListener('change', () => setCompleted(task, check.checked));

    li.querySelector('.task-title').textContent = task.title;

    // Collapsed meta line
    const meta = li.querySelector('.meta');
    if (isDone) {
      meta.append(badge(`✓ Completed ${fmtDateTime(new Date(task.completedAt))}`, 'done'));
    } else if (task.deadline) {
      const cls = status === 'overdue' ? 'overdue' : status === 'soon' ? 'soon' : '';
      meta.append(badge(`Due ${fmtDateTime(new Date(task.deadline))} · ${relative(task.deadline)}`, cls));
    }
    if (!isDone && task.startDate) {
      meta.append(badge(`Starts ${fmtDate(parseLocalDate(task.startDate))}`));
    }
    if (task.subtasks.length) {
      const doneCount = task.subtasks.filter(s => s.done).length;
      meta.append(badge(`${doneCount}/${task.subtasks.length} subtasks`));
      const bar = el('span', { class: 'progress' }, el('div'));
      bar.firstChild.style.width = `${(doneCount / task.subtasks.length) * 100}%`;
      meta.append(bar);
    }
    // Details preview (collapsed only — the full text shows when expanded)
    const preview = li.querySelector('.preview');
    if (task.details && !isOpen) {
      preview.textContent = task.details;
      preview.hidden = false;
    }

    // Subtask titles in the preview — only while the list fits on screen
    if (!compact && !isOpen && task.subtasks.length) {
      const subPreview = li.querySelector('.sub-preview');
      const shown = task.subtasks.slice(0, SUB_PREVIEW_MAX);
      for (const s of shown) {
        subPreview.append(el('span', { class: s.done ? 'sp-item done' : 'sp-item', textContent: `${s.done ? '☑' : '☐'} ${s.title}` }));
      }
      const extra = task.subtasks.length - shown.length;
      if (extra > 0) subPreview.append(el('span', { class: 'sp-more', textContent: `+${extra} more` }));
      subPreview.hidden = false;
    }

    // Open in pop-out (list) / close (pop-out)
    const mainBtn = li.querySelector('.task-main');
    const expandBtn = li.querySelector('.expand-btn');
    if (inModal) {
      mainBtn.disabled = true;
      expandBtn.textContent = '✕';
      expandBtn.setAttribute('aria-label', 'Close');
      expandBtn.addEventListener('click', closeTask);
    } else {
      const open = () => openTask(task);
      mainBtn.addEventListener('click', open);
      expandBtn.addEventListener('click', open);
      mainBtn.setAttribute('aria-haspopup', 'dialog');
      expandBtn.setAttribute('aria-label', 'Open task');
    }

    const body = li.querySelector('.task-body');
    body.hidden = !isOpen;
    if (isOpen) {
      body.append(...(editing.has(task.id) ? renderEditForm(task) : renderDetails(task)));
    }
    return li;
  }

  function renderDetails(task) {
    const isDone = !!task.completedAt;
    const nodes = [];

    nodes.push(el('p', {
      class: task.details ? 'details' : 'details none',
      textContent: task.details || 'No details.',
    }));

    // Info grid
    const info = el('dl', { class: 'info-grid' });
    const addInfo = (label, value) => info.append(el('dt', { textContent: label }), el('dd', { textContent: value }));
    addInfo('Created', fmtDateTime(new Date(task.createdAt)));
    if (task.startDate) addInfo('Start date', fmtDate(parseLocalDate(task.startDate)));
    if (task.deadline) addInfo('Deadline', fmtDateTime(new Date(task.deadline)));
    if (isDone) addInfo('Completed', fmtDateTime(new Date(task.completedAt)));

    // Subtasks
    const subWrap = el('div');
    subWrap.append(el('h3', { class: 'sub-head', textContent: 'Subtasks' }));
    const subList = el('ul', { class: 'subtasks' });
    for (const sub of task.subtasks) {
      if (editingSubId === sub.id) {
        subList.append(el('li', { class: 'subtask editing' }, renderSubtaskEditForm(task, sub)));
        continue;
      }
      const subCheck = el('input', {
        type: 'checkbox', class: 'check', checked: sub.done,
        onchange: () => { sub.done = subCheck.checked; syncWithSubtasks(task); save(); render(); },
      });
      subCheck.setAttribute('aria-label', `Subtask: ${sub.title}`);
      subList.append(el('li', { class: sub.done ? 'subtask done' : 'subtask' },
        subCheck,
        el('div', { class: 'sub-text' },
          el('span', { class: 'sub-title', textContent: sub.title }),
          sub.details ? el('p', { class: 'sub-desc', textContent: sub.details }) : null,
        ),
        el('button', {
          class: 'icon-btn', textContent: '✎', title: 'Edit subtask', 'aria-label': 'Edit subtask',
          onclick: () => {
            editingSubId = sub.id;
            render();
            document.querySelector('#overlay .sub-edit-form input')?.focus();
          },
        }),
        el('button', {
          class: 'icon-btn', textContent: '✕', title: 'Remove subtask', 'aria-label': 'Remove subtask',
          onclick: () => { task.subtasks = task.subtasks.filter(s => s.id !== sub.id); syncWithSubtasks(task); save(); render(); },
        }),
      ));
    }
    if (task.subtasks.length) subWrap.append(subList);

    if (!isDone && !addingSub.has(task.id)) {
      subWrap.append(el('button', {
        class: 'btn small ghost', type: 'button', textContent: '+ Add subtask',
        onclick: () => {
          addingSub.add(task.id);
          render();
          document.querySelector('#overlay .sub-form input')?.focus();
        },
      }));
    } else if (!isDone) {
      const closeSub = () => { addingSub.delete(task.id); render(); };
      const onKey = e => {
        if (e.key === 'Escape') closeSub();
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) subForm.requestSubmit();
      };
      const subInput = el('input', {
        class: 'input', type: 'text', placeholder: 'Subtask title…', maxLength: 200, onkeydown: onKey,
      });
      const subDesc = el('textarea', {
        class: 'input', rows: 2, placeholder: 'Description (optional)', onkeydown: onKey,
      });
      const subForm = el('form', {
        class: 'sub-form',
        onsubmit: e => {
          e.preventDefault();
          const title = subInput.value.trim();
          if (!title) { subInput.focus(); return; }
          task.subtasks.push({ id: uid(), title, details: subDesc.value.trim(), done: false });
          save();
          render();
          // keep focus in the subtask input for quick entry
          document.querySelector('#overlay .sub-form input')?.focus();
        },
      }, subInput, subDesc,
        el('div', { class: 'sub-form-actions' },
          el('button', { class: 'btn small ghost', type: 'button', textContent: 'Done', onclick: closeSub }),
          el('button', { class: 'btn small', type: 'submit', textContent: 'Add' }),
        ),
      );
      subWrap.append(subForm);
    } else if (!task.subtasks.length) {
      subWrap.append(el('p', { class: 'details none', textContent: 'No subtasks.' }));
    }
    nodes.push(subWrap);

    // Actions
    const actions = el('div', { class: 'task-actions' });
    if (isDone) {
      actions.append(el('button', { class: 'btn small', textContent: '↺ Move back to tasks', onclick: () => setCompleted(task, false) }));
    } else {
      actions.append(el('button', {
        class: 'btn small', textContent: '✎ Edit',
        onclick: () => { editing.add(task.id); render(); },
      }));
    }
    actions.append(el('button', {
      class: 'btn small ghost danger', type: 'button', textContent: 'Delete',
      onclick: () => deleteTask(task),
    }));
    // Footer: actions on the left, dates on the right (stacks below when narrow)
    nodes.push(el('div', { class: 'task-footer' }, actions, info));

    return nodes;
  }

  function renderSubtaskEditForm(task, sub) {
    const close = () => { editingSubId = null; render(); };
    const onKey = e => {
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
    };
    const title = el('input', { class: 'input', type: 'text', value: sub.title, maxLength: 200, onkeydown: onKey });
    const desc = el('textarea', { class: 'input', rows: 2, value: sub.details || '', placeholder: 'Description (optional)', onkeydown: onKey });
    const form = el('form', {
      class: 'sub-form sub-edit-form',
      onsubmit: e => {
        e.preventDefault();
        const t = title.value.trim();
        if (!t) { title.focus(); return; }
        sub.title = t;
        sub.details = desc.value.trim();
        editingSubId = null;
        save();
        render();
      },
    }, title, desc,
      el('div', { class: 'sub-form-actions' },
        el('button', { class: 'btn small ghost', type: 'button', textContent: 'Cancel', onclick: close }),
        el('button', { class: 'btn small', type: 'submit', textContent: 'Save' }),
      ),
    );
    return form;
  }

  function renderEditForm(task) {
    const title = el('input', { class: 'input', type: 'text', value: task.title, required: true, maxLength: 200 });
    const details = el('textarea', { class: 'input', rows: 4, value: task.details, placeholder: 'Details (optional)' });
    const start = el('input', { class: 'input', type: 'date', value: task.startDate || '' });
    const deadline = el('input', { class: 'input', type: 'datetime-local', value: task.deadline || '' });

    const form = el('form', {
      class: 'edit-form',
      onsubmit: e => {
        e.preventDefault();
        const t = title.value.trim();
        if (!t) return;
        task.title = t;
        task.details = details.value.trim();
        task.startDate = start.value;
        task.deadline = deadline.value;
        editing.delete(task.id);
        save();
        render();
      },
    },
      title,
      details,
      el('div', { class: 'date-row' },
        el('label', {}, 'Start date', start),
        el('label', {}, 'Deadline', deadline),
      ),
      el('div', { class: 'form-actions' },
        el('button', { type: 'button', class: 'btn ghost', textContent: 'Cancel', onclick: () => { editing.delete(task.id); render(); } }),
        el('button', { type: 'submit', class: 'btn primary', textContent: 'Save' }),
      ),
    );
    setTimeout(() => title.focus(), 0);
    return [form];
  }

  // "Busy" = the user is in the middle of typing/editing something
  const isBusy = () => !!(editing.size || editingSubId || document.activeElement?.closest('form'));

  // Re-render only when nobody is typing, so in-progress input isn't lost.
  // Also applies any synced update that arrived while the user was busy.
  const safeRender = () => {
    if (isBusy()) return;
    if (pendingRemote) applyRemote(pendingRemote);
    else render();
  };

  function applyRemote(remoteTasks) {
    pendingRemote = null;
    tasks = remoteTasks;
    if (openId && !findTask(openId)) openId = null;
    saveLocal();
    render();
  }

  // Apply a held-back remote update as soon as the user stops typing/editing.
  // (Polling is more reliable than focus events: hiding a focused form fires none.)
  setInterval(() => {
    if (pendingRemote && !isBusy()) applyRemote(pendingRemote);
  }, 1000);

  // ---------- Hooks used by sync.js ----------
  window.todoApp = {
    getTasks: () => tasks,
    onChange: fn => changeListeners.push(fn),
    /** Replace all tasks with a version from the cloud. */
    setTasks(remoteTasks) {
      if (JSON.stringify(remoteTasks) === JSON.stringify(tasks)) return;
      if (isBusy()) pendingRemote = remoteTasks;  // don't yank the form away mid-typing
      else applyRemote(remoteTasks);
    },
  };

  // Refresh relative deadline labels every minute
  setInterval(safeRender, 60000);

  // Window size decides whether subtask previews fit
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(safeRender, 150);
  });

  render();
})();
