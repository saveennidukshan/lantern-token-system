(() => {
  try {
    localStorage.removeItem('lantern-desk.register-draft.v1');
  } catch {
    // Nothing to clear when browser storage is unavailable.
  }

  const printButton = document.querySelector('[data-print-voucher]');
  if (printButton) printButton.addEventListener('click', () => window.print());

  const copyButton = document.querySelector('[data-copy-voucher-url]');
  if (copyButton) {
    copyButton.addEventListener('click', async () => {
      const value = copyButton.dataset.copyVoucherUrl || '';
      try {
        await navigator.clipboard.writeText(value);
        copyButton.textContent = 'Copied';
      } catch {
        const input = document.getElementById('voucher-url');
        if (input) {
          input.focus();
          input.select();
          copyButton.textContent = 'Select & copy';
        }
      }
    });
  }
})();
