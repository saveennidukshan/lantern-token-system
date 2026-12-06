(() => {
  const startButton = document.getElementById('start-scan');
  const stopButton = document.getElementById('stop-scan');
  const message = document.getElementById('scanner-message');
  const input = document.getElementById('voucher-code');
  const form = document.getElementById('verify-form');
  const deliveryForm = document.querySelector('[data-confirm-delivery]');

  if (deliveryForm) {
    deliveryForm.addEventListener('submit', (event) => {
      const accepted = window.confirm('Confirm that the lantern has physically been handed to the customer? This action cannot be undone.');
      if (!accepted) event.preventDefault();
    });
  }

  if (form && input) {
    try {
      const storageKey = 'lantern-desk.last-scanned-code.v1';
      const lastCode = localStorage.getItem(storageKey);
      if (!input.value && lastCode) input.value = lastCode;
      else if (input.value) localStorage.removeItem(storageKey);
    } catch {
      // Manual verification works even if localStorage is unavailable.
    }
    form.addEventListener('submit', () => {
      try { localStorage.setItem('lantern-desk.last-scanned-code.v1', input.value); } catch { /* optional */ }
    });
  }

  if (!startButton || !stopButton || !message || !input || !form) return;

  let scanner = null;
  let scanning = false;

  const setMessage = (text, isError = false) => {
    message.textContent = text;
    message.classList.toggle('message-error', isError);
  };

  const stopScanner = async () => {
    if (!scanner || !scanning) return;
    try {
      await scanner.stop();
      scanner.clear();
    } catch {
      // The camera may already have stopped because the page is navigating.
    }
    scanning = false;
    startButton.disabled = false;
    stopButton.disabled = true;
    setMessage('Camera stopped. You can scan again or enter the code manually.');
  };

  startButton.addEventListener('click', async () => {
    if (typeof window.Html5Qrcode === 'undefined') {
      setMessage('The QR scanner could not load. Enter the code manually instead.', true);
      return;
    }

    startButton.disabled = true;
    setMessage('Starting camera…');

    try {
      scanner = new window.Html5Qrcode('reader');
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 230, height: 230 }, aspectRatio: 1.0 },
        async (decodedText) => {
          input.value = decodedText;
          try { localStorage.setItem('lantern-desk.last-scanned-code.v1', decodedText); } catch { /* optional */ }
          setMessage('QR captured. Checking voucher…');
          if (scanning) {
            try { await scanner.stop(); scanner.clear(); } catch { /* already stopped */ }
            scanning = false;
          }
          form.submit();
        },
        () => {
          // Ignore per-frame decode misses; the library retries continuously.
        }
      );
      scanning = true;
      stopButton.disabled = false;
      setMessage('Camera is active. Hold the customer QR code inside the frame.');
    } catch (error) {
      scanning = false;
      startButton.disabled = false;
      stopButton.disabled = true;
      setMessage('Could not access the camera. Check browser permission or use manual code entry.', true);
    }
  });

  stopButton.addEventListener('click', stopScanner);
  window.addEventListener('pagehide', () => {
    if (scanner && scanning) scanner.stop().catch(() => {});
  });
})();
