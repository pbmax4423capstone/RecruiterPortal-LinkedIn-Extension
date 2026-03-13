(function () {
  "use strict";

  // Guard against multiple injections
  if (window.__linkedinExtensionSFBridge) {
    return;
  }
  window.__linkedinExtensionSFBridge = true;

  // ============================================
  // LISTEN FOR MESSAGES FROM EXTENSION
  // ============================================

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === "OPEN_NOTE_MODAL") {
      // Forward to Salesforce page via window.postMessage
      window.postMessage(
        {
          source: "LINKEDIN_EXTENSION",
          action: "OPEN_NOTE_MODAL",
          recordId: message.recordId
        },
        window.location.origin
      );

      sendResponse({ success: true });
    }

    return true; // Keep channel open for async
  });

  // ============================================
  // LISTEN FOR COMPLETION FROM SALESFORCE
  // ============================================

  window.addEventListener("message", (event) => {
    // Validate origin (must be same origin)
    if (event.origin !== window.location.origin) return;

    const data = event.data;
    if (data.source !== "SALESFORCE_NOTE_COMPONENT") return;

    // Forward to extension background
    chrome.runtime.sendMessage({
      action: "NOTE_OPERATION_COMPLETE",
      status: data.action
    });
  });
})();
