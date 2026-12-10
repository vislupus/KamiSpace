// Form view of a database: questions, one per property, whose answers become
// a row. Those who can edit the database build the form; everybody who can
// open the database can fill it in.
import { api } from '../../lib/api.js';
import { dateInput } from '../../lib/datepicker.js';
import { h, replace } from '../../lib/dom.js';
import { decimalMark, parseNumber } from '../../lib/format.js';
import { t } from '../../lib/i18n.js';
import { icon } from '../../lib/icons.js';
import { openMenu } from '../../lib/menu.js';
import { toastError } from '../../lib/toast.js';
import { pagePath } from '../router.js';
import { store } from '../store.js';
import { COMPUTED_TYPES, STATUS_GROUPS, TYPES, editValue, isEmpty, optionPill, personChip, renderValue } from './values.js';

/** A form that asks for everything that can be answered; the name is required. */
export function defaultForm(properties) {
  return {
    title: '',
    description: '',
    questions: properties
      .filter((prop) => !COMPUTED_TYPES.has(prop.type))
      .map((prop) => ({ property: prop.id, required: prop.type === 'title', description: '' })),
  };
}

export function renderForm(ctx) {
  const form = ctx.view.form ?? defaultForm(ctx.db.properties);
  return h('div', { class: 'db-scroll' }, ctx.canEdit && !ctx.filling ? buildForm(ctx, form) : fillForm(ctx, form));
}

// -- building ---------------------------------------------------------------------

/** What the field of a question will look like, in a word. */
function sampleOf(prop) {
  switch (prop.type) {
    case 'title':
      return t('Short answer');
    case 'text':
      return t('Long answer');
    case 'number':
      return t('A number');
    case 'date':
      return t('A date');
    case 'checkbox':
      return t('A checkbox');
    case 'url':
      return t('A link');
    case 'person':
      return t('One or more people');
    case 'relation':
      return t('Pages of another database');
    case 'multi_select':
      return t('One or more of: {options}', { options: (prop.options ?? []).map((option) => option.name).join(', ') || '…' });
    default:
      return t('One of: {options}', { options: (prop.options ?? []).map((option) => option.name).join(', ') || '…' });
  }
}

function buildForm(ctx, form) {
  let current = JSON.parse(JSON.stringify(form));
  const save = (changes, redraw = true) => {
    current = { ...current, ...changes };
    ctx.saveForm(current);
    if (redraw) draw();
  };
  const setQuestion = (index, changes, redraw = true) => {
    const questions = [...current.questions];
    questions[index] = { ...questions[index], ...changes };
    save({ questions }, redraw);
  };
  const move = (index, step) => {
    const questions = [...current.questions];
    const [moved] = questions.splice(index, 1);
    questions.splice(index + step, 0, moved);
    save({ questions });
  };

  // Stored when the field is left, so nothing is drawn again while typing.
  const title = h('input', {
    class: 'db-form-title',
    type: 'text',
    value: current.title,
    placeholder: t('Form title'),
    'aria-label': t('Form title'),
    maxLength: 200,
  });
  title.addEventListener('change', () => save({ title: title.value.trim() }, false));
  const description = h('textarea', {
    class: 'db-form-description',
    rows: 2,
    value: current.description,
    placeholder: t('Describe what the form is for (optional)'),
    'aria-label': t('Form description'),
    maxLength: 1000,
  });
  description.addEventListener('change', () => save({ description: description.value.trim() }, false));
  const list = h('div', { class: 'db-form-questions' });

  function questionCard(question, index) {
    const prop = ctx.property(question.property);
    if (!prop) return null;
    const note = h('input', {
      class: 'db-form-note',
      type: 'text',
      value: question.description,
      placeholder: t('Description (optional)'),
      'aria-label': t('Description of “{name}”', { name: prop.name }),
      maxLength: 300,
    });
    note.addEventListener('change', () => setQuestion(index, { description: note.value.trim() }, false));
    const tool = (label, iconName, onClick, disabled = false) =>
      h(
        'button',
        { class: 'icon-button', type: 'button', title: label, 'aria-label': label, disabled, onclick: onClick },
        icon(iconName, 14),
      );
    return h(
      'div',
      { class: 'db-form-question', dataset: { question: prop.id } },
      h(
        'div',
        { class: 'db-form-question-head' },
        h('span', { class: 'db-form-question-type', title: t(TYPES[prop.type].label) }, icon(TYPES[prop.type].icon, 15)),
        h(
          'span',
          { class: 'db-form-question-name' },
          prop.name,
          question.required ? h('span', { class: 'db-form-required', title: t('Required') }, ' *') : null,
        ),
        h(
          'button',
          {
            class: 'switch-row db-form-switch',
            type: 'button',
            role: 'switch',
            'aria-checked': String(question.required),
            onclick: () => setQuestion(index, { required: !question.required }),
          },
          h('span', null, t('Required')),
          h('span', { class: 'switch', 'aria-hidden': 'true' }),
        ),
        tool(t('Move up'), 'arrow-up', () => move(index, -1), index === 0),
        tool(t('Move down'), 'arrow-down', () => move(index, 1), index === current.questions.length - 1),
        tool(t('Remove the question'), 'x', () =>
          save({ questions: current.questions.filter((_, position) => position !== index) }),
        ),
      ),
      note,
      h('div', { class: 'db-form-sample' }, sampleOf(prop)),
    );
  }

  function addQuestion(anchor) {
    const asked = new Set(current.questions.map((question) => question.property));
    const ask = (prop) =>
      save({ questions: [...current.questions, { property: prop.id, required: false, description: '' }] });
    const free = ctx.db.properties.filter((prop) => !COMPUTED_TYPES.has(prop.type) && !asked.has(prop.id));
    openMenu({
      anchor,
      items: [
        free.length ? { heading: t('Ask for a property') } : null,
        ...free.map((prop) => ({ label: prop.name, icon: TYPES[prop.type].icon, onSelect: () => ask(prop) })),
        free.length ? { separator: true } : null,
        {
          label: t('New property…'),
          icon: 'plus',
          // The form asks for it as soon as it exists.
          onSelect: () =>
            ctx.addProperty(anchor, {
              onAdded: (prop) => {
                if (COMPUTED_TYPES.has(prop.type)) return;
                current = {
                  ...current,
                  questions: [...current.questions, { property: prop.id, required: false, description: '' }],
                };
                ctx.saveForm(current);
              },
            }),
        },
      ],
    });
  }

  function draw() {
    replace(
      list,
      current.questions.map(questionCard),
      current.questions.length ? null : h('div', { class: 'db-empty' }, t('The form asks nothing yet.')),
      h(
        'button',
        {
          class: 'button button-ghost db-form-add',
          type: 'button',
          onclick: (event) => addQuestion(event.currentTarget),
        },
        icon('plus', 14),
        t('Add a question'),
      ),
    );
  }
  draw();

  return h(
    'div',
    { class: 'db-form is-builder' },
    h(
      'div',
      { class: 'db-form-bar' },
      h('span', { class: 'db-form-bar-note' }, t('Every answer becomes a row of this database.')),
      h(
        'button',
        { class: 'button button-small', type: 'button', dataset: { form: 'preview' }, onclick: () => ctx.setFilling(true) },
        icon('eye', 14),
        t('Preview'),
      ),
      h(
        'button',
        { class: 'button button-small button-primary', type: 'button', dataset: { form: 'share' }, onclick: ctx.copyFormLink },
        icon('link', 14),
        t('Share form'),
      ),
    ),
    title,
    description,
    list,
  );
}

// -- filling in -------------------------------------------------------------------

/** Buttons to choose one or several of a few things. */
function choices(items, { multi, label, onChange }) {
  let chosen = [];
  const group = h('div', { class: 'db-form-choices', role: multi ? 'group' : 'radiogroup', 'aria-label': label });
  const draw = () =>
    replace(
      group,
      items.map(([key, content]) =>
        h(
          'button',
          {
            class: `db-form-choice${chosen.includes(key) ? ' is-on' : ''}`,
            type: 'button',
            role: multi ? 'checkbox' : 'radio',
            'aria-checked': String(chosen.includes(key)),
            onclick: () => {
              if (chosen.includes(key)) chosen = chosen.filter((item) => item !== key);
              else chosen = multi ? [...chosen, key] : [key];
              onChange(multi ? (chosen.length ? chosen : null) : (chosen[0] ?? null));
              draw();
            },
          },
          content,
        ),
      ),
    );
  draw();
  return group;
}

/** The field that answers a property. `set(value)` is told every change. */
function fieldFor(prop, set) {
  const label = prop.name;
  switch (prop.type) {
    case 'text': {
      const input = h('textarea', { class: 'input db-form-input', rows: 3, 'aria-label': label, maxLength: 2000 });
      input.addEventListener('input', () => set(input.value.trim() || null));
      return input;
    }
    case 'number': {
      const input = h('input', {
        class: 'input db-form-input',
        type: 'text',
        inputMode: 'decimal',
        placeholder: `0${decimalMark()}00`,
        'aria-label': label,
      });
      input.addEventListener('input', () => set(input.value.trim() === '' ? null : parseNumber(input.value.trim())));
      return input;
    }
    case 'select':
    case 'status': {
      const options =
        prop.type === 'status'
          ? STATUS_GROUPS.flatMap(([group]) => (prop.options ?? []).filter((option) => (option.group ?? 'todo') === group))
          : (prop.options ?? []);
      return choices(
        options.map((option) => [option.id, optionPill(option, { status: prop.type === 'status' })]),
        { multi: false, label, onChange: set },
      );
    }
    case 'multi_select':
      return choices(
        (prop.options ?? []).map((option) => [option.id, optionPill(option)]),
        { multi: true, label, onChange: set },
      );
    case 'person':
      return choices(
        [...store.users].map(([id]) => [id, personChip(id)]),
        { multi: true, label, onChange: set },
      );
    case 'date':
      return dateInput({ value: null, label, onChange: (day) => set(day ? { start: day } : null) }).el;
    case 'checkbox': {
      const box = h('input', { type: 'checkbox', 'aria-label': label });
      box.addEventListener('change', () => set(box.checked ? true : null));
      return h('label', { class: 'checkbox' }, box, t('Yes'));
    }
    case 'relation': {
      let value = null;
      const shown = h('span', { class: 'db-form-related' });
      const button = h(
        'button',
        {
          class: 'button button-small',
          type: 'button',
          onclick: () =>
            editValue(prop, value, button, {
              onChange: (next) => {
                value = next;
                set(next);
                replace(shown, renderValue(prop, next));
              },
              onProperty: () => {},
            }),
        },
        icon('relation', 14),
        t('Choose pages…'),
      );
      return h('div', { class: 'db-form-relation' }, button, shown);
    }
    default: {
      const input = h('input', {
        class: 'input db-form-input',
        type: 'text',
        placeholder: prop.type === 'url' ? 'https://…' : '',
        'aria-label': label,
        maxLength: prop.type === 'title' ? 300 : 2000,
      });
      input.addEventListener('input', () => set(input.value.trim() || null));
      return input;
    }
  }
}

function fillForm(ctx, form) {
  const { db, view } = ctx;
  const answers = {};
  const errors = new Map();
  const el = h('div', { class: 'db-form' });

  const questions = form.questions
    .map((question) => ({ question, prop: ctx.property(question.property) }))
    .filter(({ prop }) => prop && !COMPUTED_TYPES.has(prop.type));

  const fields = questions.map(({ question, prop }) => {
    const error = h('div', { class: 'db-form-error', role: 'alert', hidden: true });
    errors.set(prop.id, error);
    return h(
      'div',
      { class: 'db-form-field', dataset: { question: prop.id } },
      h(
        'div',
        { class: 'db-form-label' },
        prop.name,
        question.required ? h('span', { class: 'db-form-required', title: t('Required') }, ' *') : null,
      ),
      question.description ? h('div', { class: 'db-form-help' }, question.description) : null,
      fieldFor(prop, (value) => {
        answers[prop.id] = value;
        error.hidden = true;
      }),
      error,
    );
  });

  const send = h('button', { class: 'button button-primary db-form-send', type: 'submit' }, t('Submit'));

  async function submit(event) {
    event.preventDefault();
    let first = null;
    for (const { question, prop } of questions) {
      const error = errors.get(prop.id);
      const value = answers[prop.id];
      // A number that could not be read is said so, required or not.
      const unread = prop.type === 'number' && value === null && prop.id in answers && el.querySelector(`[data-question="${prop.id}"] input`)?.value.trim();
      const missing = question.required && isEmpty(value);
      if (!missing && !unread) continue;
      error.textContent = unread ? t('This is not a number') : t('This question needs an answer');
      error.hidden = false;
      first ??= error;
    }
    if (first) {
      first.closest('.db-form-field').scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    send.disabled = true;
    try {
      const { title = null, ...values } = answers;
      await api.post(`/api/databases/${db.id}/forms/${view.id}`, { title: title ?? '', values });
      ctx.afterSubmit();
      replace(
        el,
        h(
          'div',
          { class: 'db-form-done' },
          h('span', { class: 'db-form-done-icon' }, icon('check', 22)),
          h('h2', null, t('Thank you!')),
          h('p', null, t('Your answer was recorded.')),
          h('button', { class: 'button', type: 'button', onclick: ctx.redraw }, t('Submit another answer')),
        ),
      );
    } catch (error) {
      toastError(error, t('Could not send the form'));
      send.disabled = false;
    }
  }

  replace(
    el,
    ctx.canEdit && !ctx.formOnly
      ? h(
          'div',
          { class: 'db-form-bar' },
          h('span', { class: 'db-form-bar-note' }, t('This is how the form looks to the people who fill it in.')),
          h(
            'button',
            { class: 'button button-small', type: 'button', dataset: { form: 'edit' }, onclick: () => ctx.setFilling(false) },
            icon('pencil', 14),
            t('Back to editing'),
          ),
        )
      : null,
    h(
      'form',
      { class: 'db-form-sheet', novalidate: true, onsubmit: submit },
      h('h1', { class: 'db-form-heading' }, form.title || db.title || t('Untitled')),
      form.description ? h('p', { class: 'db-form-intro' }, form.description) : null,
      fields,
      fields.length ? send : h('div', { class: 'db-empty' }, t('The form asks nothing yet.')),
    ),
    ctx.formOnly && ctx.canEdit
      ? h('a', { class: 'db-form-back', href: pagePath(db.id) }, icon('database', 14), t('Open the database'))
      : null,
  );
  return el;
}
