(() => {
  const form = document.querySelector('[data-draft-form]');
  if (!form) return;

  const storageKey = 'lantern-desk.register-draft.v1';
  const fields = [...form.querySelectorAll('[data-draft-field]')];
  const button = document.getElementById('issue-button');

  const saveDraft = () => {
    const draft = {};
    for (const field of fields) {
      if (!field.name) continue;
      draft[field.name] = field.type === 'checkbox' ? field.checked : field.value;
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      // The server database still saves orders if browser storage is disabled.
    }
  };

  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
    if (saved && typeof saved === 'object') {
      for (const field of fields) {
        if (!(field.name in saved)) continue;
        if (field.type === 'checkbox') field.checked = Boolean(saved[field.name]);
        else if (!field.value || field.name === 'submissionId') field.value = String(saved[field.name]);
      }
    }
  } catch {
    // Ignore unavailable or malformed local draft data.
  }

  form.addEventListener('input', saveDraft);
  form.addEventListener('change', saveDraft);
  form.addEventListener('submit', () => {
    saveDraft();
    if (button) {
      button.disabled = true;
      button.textContent = 'Saving voucher…';
    }
  });
})();
