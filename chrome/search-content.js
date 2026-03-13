// Content script - runs on LinkedIn Recruiter search results pages
// Adds checkboxes to search result cards for bulk candidate import to Salesforce

(function () {
  const DEBUG = false;

  function debugLog(message, ...args) {
    if (DEBUG) {
      console.log("[SF-Search]", message, ...args);
    }
  }

  function escapeHtml(str) {
    if (!str) return "";
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  function isExtensionContextValid() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  if (window.__sfSearchContentLoaded) {
    debugLog("Already loaded, skipping...");
    return;
  }
  window.__sfSearchContentLoaded = true;

  debugLog("Search content script loaded on:", window.location.href);

  // Track processed cards to avoid duplicate checkbox injection
  const processedCards = new Set();

  // Selected candidates for import
  const selectedCandidates = new Map();

  // ============================================
  // SEARCH RESULT CARD EXTRACTION
  // ============================================

  function findSearchResultCards() {
    // LinkedIn Recruiter search results use various card structures
    const selectors = [
      "[data-test-search-result]",
      '[data-test*="search-result"]',
      'li[class*="search-result"]',
      'li[class*="result-card"]',
      ".hiring-search-results-list li",
      '[class*="hiring-search"] li'
    ];

    for (const selector of selectors) {
      const cards = document.querySelectorAll(selector);
      if (cards.length > 0) {
        debugLog("Found", cards.length, "result cards via:", selector);
        return Array.from(cards);
      }
    }

    // Fallback: find containers with profile links
    const profileLinks = document.querySelectorAll(
      'a[href*="/talent/profile/"], a[href*="/talent/hire/"]'
    );
    if (profileLinks.length > 0) {
      debugLog(
        "Found",
        profileLinks.length,
        "profile links, extracting parent cards"
      );
      const cards = new Set();
      for (const link of profileLinks) {
        // Walk up to find a list item or card container
        let el = link.parentElement;
        let depth = 0;
        while (el && depth < 6) {
          if (
            el.tagName === "LI" ||
            el.getAttribute("role") === "listitem" ||
            el.dataset?.testSearchResult !== undefined
          ) {
            cards.add(el);
            break;
          }
          el = el.parentElement;
          depth++;
        }
      }
      return Array.from(cards);
    }

    debugLog("No search result cards found");
    return [];
  }

  function extractCandidateFromCard(card) {
    // Extract LinkedIn profile URL
    const profileLink = card.querySelector(
      'a[href*="/talent/profile/"], a[href*="/talent/hire/"]'
    );
    if (!profileLink) return null;

    const linkedinUrl = profileLink.href.split("?")[0];

    // Skip if already processed
    if (processedCards.has(linkedinUrl)) return null;

    // Extract name from the profile link or nearby heading
    let name = "";
    const nameEl = profileLink.querySelector("span, strong") || profileLink;
    name = nameEl.textContent.trim();

    // If name looks like it has extra text, try to clean it
    if (!name || name.length > 80) {
      const h3 = card.querySelector('h3, h4, [class*="name"]');
      if (h3) name = h3.textContent.trim();
    }

    if (!name || name.length < 2) return null;

    // Extract first/last name
    const nameParts = name.split(/\s+/).filter((p) => p.length > 0);
    const firstName = nameParts[0] || "";
    const lastName = nameParts.slice(1).join(" ") || "";

    // Extract headline
    let headline = "";
    const headlineEl = card.querySelector(
      '[class*="headline"], [class*="title"], [class*="subtitle"], p, [class*="occupation"]'
    );
    if (headlineEl) {
      const text = headlineEl.textContent.trim();
      if (text && text !== name && text.length > 5 && text.length < 200) {
        headline = text;
      }
    }

    // Extract location
    let location = "";
    const locationEl = card.querySelector(
      '[class*="location"], [class*="geo"]'
    );
    if (locationEl) {
      location = locationEl.textContent.trim();
    }

    return {
      firstName,
      lastName,
      headline,
      location,
      linkedinUrl,
      cardElement: card
    };
  }

  // ============================================
  // CHECKBOX INJECTION
  // ============================================

  function injectCheckbox(card, candidate) {
    if (card.querySelector(".sf-bulk-checkbox")) return;

    processedCards.add(candidate.linkedinUrl);

    const wrapper = document.createElement("div");
    wrapper.className = "sf-bulk-checkbox";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id =
      "sf-cb-" + candidate.linkedinUrl.replace(/[^a-zA-Z0-9]/g, "_");

    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        selectedCandidates.set(candidate.linkedinUrl, candidate);
      } else {
        selectedCandidates.delete(candidate.linkedinUrl);
      }
      updateToolbar();
    });

    wrapper.appendChild(checkbox);

    // Insert at the beginning of the card
    card.style.position = card.style.position || "relative";
    card.insertBefore(wrapper, card.firstChild);
  }

  // ============================================
  // FLOATING TOOLBAR
  // ============================================

  let toolbar = null;

  function createToolbar() {
    if (toolbar) return;

    toolbar = document.createElement("div");
    toolbar.id = "sf-bulk-toolbar";
    toolbar.innerHTML = `
      <div class="sf-bulk-toolbar-inner">
        <label class="sf-bulk-select-all">
          <input type="checkbox" id="sf-select-all"> Select All
        </label>
        <span id="sf-selected-count">0 selected</span>
        <button id="sf-bulk-import" disabled>Import to Salesforce</button>
      </div>
    `;

    document.body.appendChild(toolbar);

    // Select All handler
    document.getElementById("sf-select-all").addEventListener("change", (e) => {
      const checkboxes = document.querySelectorAll(
        '.sf-bulk-checkbox input[type="checkbox"]'
      );
      for (const cb of checkboxes) {
        cb.checked = e.target.checked;
        cb.dispatchEvent(new Event("change"));
      }
    });

    // Import handler
    document
      .getElementById("sf-bulk-import")
      .addEventListener("click", handleBulkImport);
  }

  function updateToolbar() {
    const countEl = document.getElementById("sf-selected-count");
    const importBtn = document.getElementById("sf-bulk-import");
    if (countEl) {
      countEl.textContent = selectedCandidates.size + " selected";
    }
    if (importBtn) {
      importBtn.disabled = selectedCandidates.size === 0;
    }
  }

  // ============================================
  // BULK IMPORT
  // ============================================

  async function handleBulkImport() {
    const candidates = Array.from(selectedCandidates.values()).map((c) => ({
      firstName: c.firstName,
      lastName: c.lastName,
      headline: c.headline,
      location: c.location,
      linkedinUrl: c.linkedinUrl
    }));

    if (candidates.length === 0) return;

    if (candidates.length > 50) {
      if (
        !confirm(
          `You are about to import ${candidates.length} candidates. This will use approximately ${candidates.length * 3} Salesforce API calls. Continue?`
        )
      ) {
        return;
      }
    }

    debugLog("Starting bulk import of", candidates.length, "candidates");

    if (!isExtensionContextValid()) {
      alert("Extension was updated. Please refresh the page.");
      return;
    }

    // Show progress overlay
    showProgressOverlay(candidates.length);

    try {
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          { action: "batchCreateCandidates", candidates },
          (response) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(response);
            }
          }
        );
      });

      if (response && response.success) {
        showResults(response.results);
      } else {
        showError(response?.error || "Bulk import failed");
      }
    } catch (error) {
      debugLog("Bulk import error:", error);
      showError(error.message);
    }
  }

  // ============================================
  // PROGRESS AND RESULTS OVERLAY
  // ============================================

  function showProgressOverlay(total) {
    removeOverlay();

    const overlay = document.createElement("div");
    overlay.id = "sf-bulk-overlay";
    overlay.innerHTML = `
      <div class="sf-bulk-overlay-content">
        <h3>Importing Candidates to Salesforce</h3>
        <div class="sf-progress-bar-container">
          <div class="sf-progress-bar" id="sf-progress-bar" style="width: 0%"></div>
        </div>
        <p id="sf-progress-text">Preparing import of ${total} candidates...</p>
      </div>
    `;

    document.body.appendChild(overlay);
  }

  function showResults(results) {
    const overlay = document.getElementById("sf-bulk-overlay");
    if (!overlay) return;

    const created = results.filter((r) => r.status === "created").length;
    const duplicates = results.filter((r) => r.status === "duplicate").length;
    const errors = results.filter((r) => r.status === "error").length;

    let resultsHtml = `
      <h3>Import Complete</h3>
      <div class="sf-results-summary">
        <div class="sf-result-stat sf-stat-created">${created} Created</div>
        <div class="sf-result-stat sf-stat-duplicate">${duplicates} Duplicates Skipped</div>
        ${errors > 0 ? `<div class="sf-result-stat sf-stat-error">${errors} Errors</div>` : ""}
      </div>
      <div class="sf-results-details">
    `;

    for (const r of results) {
      const icon =
        r.status === "created"
          ? "\u2705"
          : r.status === "duplicate"
            ? "\u23ed\ufe0f"
            : "\u274c";
      resultsHtml += `<div class="sf-result-row">${icon} ${escapeHtml(r.name)} - ${escapeHtml(r.status)}${r.error ? ": " + escapeHtml(r.error) : ""}</div>`;
    }

    resultsHtml += `
      </div>
      <button id="sf-close-overlay" class="sf-overlay-close-btn">Close</button>
    `;

    overlay.querySelector(".sf-bulk-overlay-content").innerHTML = resultsHtml;

    document
      .getElementById("sf-close-overlay")
      .addEventListener("click", () => {
        removeOverlay();
        // Uncheck all checkboxes
        selectedCandidates.clear();
        const checkboxes = document.querySelectorAll(
          '.sf-bulk-checkbox input[type="checkbox"]'
        );
        for (const cb of checkboxes) {
          cb.checked = false;
        }
        updateToolbar();
      });
  }

  function showError(message) {
    const overlay = document.getElementById("sf-bulk-overlay");
    if (!overlay) return;

    overlay.querySelector(".sf-bulk-overlay-content").innerHTML = `
      <h3>Import Error</h3>
      <p class="sf-error-message">${escapeHtml(message)}</p>
      <p>Please make sure you are connected to Salesforce via the extension popup.</p>
      <button id="sf-close-overlay" class="sf-overlay-close-btn">Close</button>
    `;

    document
      .getElementById("sf-close-overlay")
      .addEventListener("click", removeOverlay);
  }

  function removeOverlay() {
    const overlay = document.getElementById("sf-bulk-overlay");
    if (overlay) overlay.remove();
  }

  // ============================================
  // SCAN AND INJECT
  // ============================================

  function scanAndInjectCheckboxes() {
    const cards = findSearchResultCards();
    let injectedCount = 0;

    for (const card of cards) {
      const candidate = extractCandidateFromCard(card);
      if (candidate) {
        injectCheckbox(card, candidate);
        injectedCount++;
      }
    }

    if (injectedCount > 0) {
      debugLog("Injected checkboxes on", injectedCount, "new cards");
      createToolbar();
    }
  }

  // ============================================
  // INITIALIZATION
  // ============================================

  // Initial scan after page settles
  setTimeout(scanAndInjectCheckboxes, 2000);

  // Watch for new cards loaded via infinite scroll
  const observer = new MutationObserver(() => {
    // Debounce to avoid rapid-fire on scroll
    clearTimeout(observer._debounceTimer);
    observer._debounceTimer = setTimeout(scanAndInjectCheckboxes, 500);
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Listen for progress updates from background
  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === "batchProgress") {
      const progressBar = document.getElementById("sf-progress-bar");
      const progressText = document.getElementById("sf-progress-text");
      if (progressBar && progressText) {
        const pct = Math.round((message.current / message.total) * 100);
        progressBar.style.width = pct + "%";
        progressText.textContent = `Processing ${message.current} of ${message.total}: ${message.name} (${message.status})`;
      }
    }
  });
})();
