// Content script - runs on LinkedIn Recruiter pipeline/project pages
// Scrapes pipeline candidates with stage mapping and bulk imports to Salesforce

(function () {
  const DEBUG = false;

  function debugLog(message, ...args) {
    if (DEBUG) {
      console.log("[SF-Pipeline]", message, ...args);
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

  if (window.__sfPipelineContentLoaded) {
    debugLog("Already loaded, skipping...");
    return;
  }
  window.__sfPipelineContentLoaded = true;

  debugLog("Pipeline content script loaded on:", window.location.href);

  // LinkedIn Recruiter stage to Salesforce Status__c mapping
  const STAGE_MAP = {
    prospect: "Lead",
    new: "Lead",
    contacted: "Lead",
    responded: "Active/In Process",
    screening: "Active/In Process",
    "phone screen": "Active/In Process",
    interview: "Active/In Process",
    interviewing: "Active/In Process",
    offer: "Contracting Started",
    hired: "Contracted- Career",
    archived: "No Show/Dead File",
    rejected: "No Show/Dead File",
    "not a fit": "No Show/Dead File",
    withdrawn: "Candidate Withdrew"
  };

  function mapStageToStatus(linkedinStage) {
    if (!linkedinStage) return "Lead";
    const normalized = linkedinStage.toLowerCase().trim();
    return STAGE_MAP[normalized] || "Lead";
  }

  // Selected candidates for import
  const selectedCandidates = new Map();

  // ============================================
  // PIPELINE EXTRACTION
  // ============================================

  function extractPipelineCandidates() {
    const candidates = [];

    // Strategy 1: Kanban board columns
    const columns = findKanbanColumns();
    if (columns.length > 0) {
      debugLog("Found Kanban board with", columns.length, "columns");
      for (const col of columns) {
        const stageName = extractColumnStageName(col.header);
        const cards = findCandidateCardsInColumn(col.element);
        for (const card of cards) {
          const candidate = extractCandidateFromPipelineCard(card, stageName);
          if (candidate) {
            candidates.push(candidate);
          }
        }
      }
      return candidates;
    }

    // Strategy 2: List/table view
    const listItems = findListViewCandidates();
    if (listItems.length > 0) {
      debugLog("Found list view with", listItems.length, "candidates");
      for (const item of listItems) {
        const candidate = extractCandidateFromListRow(item);
        if (candidate) {
          candidates.push(candidate);
        }
      }
      return candidates;
    }

    debugLog("No pipeline candidates found");
    return candidates;
  }

  function findKanbanColumns() {
    const columns = [];

    // Try various Kanban board selectors
    const columnSelectors = [
      '[class*="pipeline-column"]',
      '[class*="kanban-column"]',
      '[class*="stage-column"]',
      '[data-test*="pipeline-column"]',
      '[role="group"]'
    ];

    for (const selector of columnSelectors) {
      const els = document.querySelectorAll(selector);
      if (els.length >= 2) {
        debugLog("Found columns via:", selector);
        for (const el of els) {
          const header = el.querySelector(
            'h2, h3, h4, [class*="header"], [class*="title"]'
          );
          columns.push({ element: el, header: header });
        }
        return columns;
      }
    }

    // Fallback: look for structural patterns
    // Kanban boards typically have a horizontal scrolling container with multiple child divs
    const containers = document.querySelectorAll(
      '[class*="board"], [class*="pipeline"], [class*="kanban"]'
    );
    for (const container of containers) {
      const children = container.children;
      if (children.length >= 2) {
        let hasProfileLinks = false;
        for (const child of children) {
          if (child.querySelector('a[href*="/talent/profile/"]')) {
            hasProfileLinks = true;
            break;
          }
        }
        if (hasProfileLinks) {
          debugLog("Found Kanban columns via structural analysis");
          for (const child of children) {
            const header = child.querySelector('h2, h3, h4, [class*="header"]');
            columns.push({ element: child, header: header });
          }
          return columns;
        }
      }
    }

    return columns;
  }

  function extractColumnStageName(headerEl) {
    if (!headerEl) return "Unknown";
    const text = headerEl.textContent.trim();
    // Clean up stage name - remove counts like "Interview (5)"
    return text.replace(/\s*\(\d+\)\s*$/, "").trim();
  }

  function findCandidateCardsInColumn(columnEl) {
    // Find candidate cards within a Kanban column
    const cards = columnEl.querySelectorAll(
      'a[href*="/talent/profile/"], a[href*="/talent/hire/"]'
    );

    // Walk up to find the card container for each profile link
    const cardElements = new Set();
    for (const link of cards) {
      let el = link.parentElement;
      let depth = 0;
      while (el && el !== columnEl && depth < 5) {
        if (
          el.tagName === "LI" ||
          el.getAttribute("role") === "listitem" ||
          el.classList.toString().includes("card") ||
          el.dataset?.testSearchResult !== undefined
        ) {
          cardElements.add(el);
          break;
        }
        el = el.parentElement;
        depth++;
      }
      // If no card container found, use the link's immediate parent
      if (depth >= 5 || !el || el === columnEl) {
        cardElements.add(link.parentElement);
      }
    }

    return Array.from(cardElements);
  }

  function extractCandidateFromPipelineCard(card, stageName) {
    const profileLink = card.querySelector(
      'a[href*="/talent/profile/"], a[href*="/talent/hire/"]'
    );
    if (!profileLink) return null;

    const linkedinUrl = profileLink.href.split("?")[0];

    // Extract name
    let name = "";
    const nameEl = profileLink.querySelector("span, strong") || profileLink;
    name = nameEl.textContent.trim();

    if (!name || name.length < 2 || name.length > 80) {
      const heading = card.querySelector('h3, h4, [class*="name"]');
      if (heading) name = heading.textContent.trim();
    }

    if (!name || name.length < 2) return null;

    const nameParts = name.split(/\s+/).filter((p) => p.length > 0);
    const firstName = nameParts[0] || "";
    const lastName = nameParts.slice(1).join(" ") || "";

    // Extract headline
    let headline = "";
    const headlineEl = card.querySelector(
      '[class*="headline"], [class*="title"], [class*="subtitle"]'
    );
    if (headlineEl) {
      const text = headlineEl.textContent.trim();
      if (text && text !== name && text.length > 3 && text.length < 200) {
        headline = text;
      }
    }

    return {
      firstName,
      lastName,
      headline,
      linkedinUrl,
      linkedinStage: stageName,
      salesforceStatus: mapStageToStatus(stageName)
    };
  }

  function findListViewCandidates() {
    // List/table view candidates
    const selectors = [
      'tr[class*="candidate"]',
      'li[class*="candidate"]',
      '[data-test*="candidate-row"]',
      'tr:has(a[href*="/talent/profile/"])',
      'li:has(a[href*="/talent/profile/"])'
    ];

    for (const selector of selectors) {
      try {
        const items = document.querySelectorAll(selector);
        if (items.length > 0) {
          debugLog("Found list items via:", selector);
          return Array.from(items);
        }
      } catch (e) {
        // :has() may not be supported in older browsers
        continue;
      }
    }

    return [];
  }

  function extractCandidateFromListRow(row) {
    const profileLink = row.querySelector(
      'a[href*="/talent/profile/"], a[href*="/talent/hire/"]'
    );
    if (!profileLink) return null;

    const linkedinUrl = profileLink.href.split("?")[0];

    let name = "";
    const nameEl = profileLink.querySelector("span, strong") || profileLink;
    name = nameEl.textContent.trim();
    if (!name || name.length < 2) return null;

    const nameParts = name.split(/\s+/).filter((p) => p.length > 0);

    // Try to find stage from the row
    let stageName = "";
    const stageEl = row.querySelector(
      '[class*="stage"], [class*="status"], [class*="pipeline"]'
    );
    if (stageEl) {
      stageName = stageEl.textContent.trim();
    }

    return {
      firstName: nameParts[0] || "",
      lastName: nameParts.slice(1).join(" ") || "",
      headline: "",
      linkedinUrl,
      linkedinStage: stageName || "Unknown",
      salesforceStatus: mapStageToStatus(stageName)
    };
  }

  // ============================================
  // IMPORT PANEL UI
  // ============================================

  function extractProjectName() {
    const selectors = [
      "h1",
      '[class*="project-name"]',
      '[class*="pipeline-name"]',
      '[data-test*="project-name"]'
    ];

    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el) {
        const text = el.textContent.trim();
        if (
          text &&
          text.length > 1 &&
          text.length < 100 &&
          !text.includes("LinkedIn") &&
          !text.includes("Recruiter")
        ) {
          return text;
        }
      }
    }
    return "LinkedIn Recruiter Pipeline";
  }

  function showImportPanel() {
    removePanel();

    const candidates = extractPipelineCandidates();

    if (candidates.length === 0) {
      alert(
        "No candidates found on this pipeline page. Make sure candidates are visible on the page."
      );
      return;
    }

    const projectName = extractProjectName();
    selectedCandidates.clear();

    const panel = document.createElement("div");
    panel.id = "sf-pipeline-panel";

    let tableRows = "";
    for (const c of candidates) {
      const key = c.linkedinUrl;
      tableRows += `
        <tr class="sf-pipeline-row" data-url="${escapeHtml(key)}">
          <td><input type="checkbox" class="sf-pipeline-cb" data-url="${escapeHtml(key)}" checked></td>
          <td>${escapeHtml(c.firstName)} ${escapeHtml(c.lastName)}</td>
          <td class="sf-stage-cell">${escapeHtml(c.linkedinStage)}</td>
          <td class="sf-status-cell">${escapeHtml(c.salesforceStatus)}</td>
        </tr>
      `;
      selectedCandidates.set(key, c);
    }

    panel.innerHTML = `
      <div class="sf-pipeline-panel-header">
        <h3>Import to Salesforce</h3>
        <p class="sf-pipeline-project">${projectName} - ${candidates.length} candidates</p>
        <button id="sf-pipeline-close" class="sf-pipeline-close-btn">&times;</button>
      </div>
      <div class="sf-pipeline-table-wrapper">
        <table class="sf-pipeline-table">
          <thead>
            <tr>
              <th><input type="checkbox" id="sf-pipeline-select-all" checked></th>
              <th>Name</th>
              <th>LinkedIn Stage</th>
              <th>SF Status</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
      <div class="sf-pipeline-footer">
        <span id="sf-pipeline-count">${candidates.length} selected</span>
        <button id="sf-pipeline-import">Import Selected</button>
      </div>
    `;

    document.body.appendChild(panel);

    // Event handlers
    document
      .getElementById("sf-pipeline-close")
      .addEventListener("click", removePanel);

    document
      .getElementById("sf-pipeline-select-all")
      .addEventListener("change", (e) => {
        const checkboxes = panel.querySelectorAll(".sf-pipeline-cb");
        for (const cb of checkboxes) {
          cb.checked = e.target.checked;
          const url = cb.dataset.url;
          const candidate = candidates.find((c) => c.linkedinUrl === url);
          if (e.target.checked && candidate) {
            selectedCandidates.set(url, candidate);
          } else {
            selectedCandidates.delete(url);
          }
        }
        updatePipelineCount();
      });

    panel.addEventListener("change", (e) => {
      if (e.target.classList.contains("sf-pipeline-cb")) {
        const url = e.target.dataset.url;
        const candidate = candidates.find((c) => c.linkedinUrl === url);
        if (e.target.checked && candidate) {
          selectedCandidates.set(url, candidate);
        } else {
          selectedCandidates.delete(url);
        }
        updatePipelineCount();
      }
    });

    document
      .getElementById("sf-pipeline-import")
      .addEventListener("click", handlePipelineImport);
  }

  function updatePipelineCount() {
    const countEl = document.getElementById("sf-pipeline-count");
    if (countEl) {
      countEl.textContent = selectedCandidates.size + " selected";
    }
  }

  function removePanel() {
    const panel = document.getElementById("sf-pipeline-panel");
    if (panel) panel.remove();
  }

  async function handlePipelineImport() {
    const candidates = Array.from(selectedCandidates.values()).map((c) => ({
      firstName: c.firstName,
      lastName: c.lastName,
      headline: c.headline || "",
      location: "",
      linkedinUrl: c.linkedinUrl,
      status: c.salesforceStatus
    }));

    if (candidates.length === 0) return;

    if (candidates.length > 50) {
      if (
        !confirm(
          `You are about to import ${candidates.length} candidates. Continue?`
        )
      ) {
        return;
      }
    }

    debugLog("Starting pipeline import of", candidates.length, "candidates");

    if (!isExtensionContextValid()) {
      showPipelineError("Extension was updated. Please refresh the page.");
      return;
    }

    // Replace panel content with progress
    const panel = document.getElementById("sf-pipeline-panel");
    if (panel) {
      panel.querySelector(".sf-pipeline-table-wrapper").innerHTML = `
        <div class="sf-pipeline-progress">
          <div class="sf-progress-bar-container">
            <div class="sf-progress-bar" id="sf-pipeline-progress-bar" style="width: 0%"></div>
          </div>
          <p id="sf-pipeline-progress-text">Preparing import...</p>
        </div>
      `;
      panel.querySelector(".sf-pipeline-footer").style.display = "none";
    }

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
        showPipelineResults(response.results);
      } else {
        showPipelineError(response?.error || "Pipeline import failed");
      }
    } catch (error) {
      debugLog("Pipeline import error:", error);
      showPipelineError(error.message);
    }
  }

  function showPipelineResults(results) {
    const panel = document.getElementById("sf-pipeline-panel");
    if (!panel) return;

    const created = results.filter((r) => r.status === "created").length;
    const duplicates = results.filter((r) => r.status === "duplicate").length;
    const errors = results.filter((r) => r.status === "error").length;

    let html = `
      <div class="sf-pipeline-results">
        <div class="sf-results-summary">
          <div class="sf-result-stat sf-stat-created">${created} Created</div>
          <div class="sf-result-stat sf-stat-duplicate">${duplicates} Duplicates</div>
          ${errors > 0 ? `<div class="sf-result-stat sf-stat-error">${errors} Errors</div>` : ""}
        </div>
    `;

    for (const r of results) {
      const icon =
        r.status === "created"
          ? "\u2705"
          : r.status === "duplicate"
            ? "\u23ed\ufe0f"
            : "\u274c";
      html += `<div class="sf-result-row">${icon} ${escapeHtml(r.name)} - ${escapeHtml(r.status)}</div>`;
    }

    html += "</div>";

    const tableWrapper =
      panel.querySelector(".sf-pipeline-table-wrapper") ||
      panel.querySelector(".sf-pipeline-progress")?.parentElement;
    if (tableWrapper) {
      tableWrapper.innerHTML = html;
    }

    const footer = panel.querySelector(".sf-pipeline-footer");
    if (footer) {
      footer.style.display = "flex";
      footer.innerHTML =
        '<button id="sf-pipeline-done" class="sf-pipeline-import-btn">Done</button>';
      document
        .getElementById("sf-pipeline-done")
        .addEventListener("click", removePanel);
    }
  }

  function showPipelineError(message) {
    const panel = document.getElementById("sf-pipeline-panel");
    if (!panel) return;

    const tableWrapper =
      panel.querySelector(".sf-pipeline-table-wrapper") ||
      panel.querySelector(".sf-pipeline-progress")?.parentElement;
    if (tableWrapper) {
      tableWrapper.innerHTML = `
        <div class="sf-pipeline-error">
          <p class="sf-error-message">${escapeHtml(message)}</p>
          <p>Make sure you are connected to Salesforce via the extension popup.</p>
        </div>
      `;
    }
  }

  // ============================================
  // IMPORT BUTTON
  // ============================================

  function addImportButton() {
    if (document.getElementById("sf-pipeline-import-btn")) return;

    const btn = document.createElement("button");
    btn.id = "sf-pipeline-import-btn";
    btn.innerHTML = "\u2601\ufe0f Import Pipeline to Salesforce";
    btn.style.cssText = `
      position: fixed;
      top: 100px;
      right: 20px;
      z-index: 9999;
      background: linear-gradient(135deg, #0176d3 0%, #014486 100%);
      color: white;
      border: none;
      padding: 12px 20px;
      border-radius: 24px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 4px 12px rgba(1, 118, 211, 0.3);
      transition: all 0.2s;
    `;

    btn.addEventListener("mouseenter", () => {
      btn.style.transform = "translateY(-2px) scale(1.05)";
      btn.style.boxShadow = "0 6px 16px rgba(1, 118, 211, 0.4)";
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.transform = "translateY(0) scale(1)";
      btn.style.boxShadow = "0 4px 12px rgba(1, 118, 211, 0.3)";
    });

    btn.addEventListener("click", showImportPanel);

    document.body.appendChild(btn);
    debugLog("Import pipeline button added");
  }

  // ============================================
  // INITIALIZATION
  // ============================================

  // Wait for page to load, then add button
  setTimeout(addImportButton, 2000);

  // Watch for SPA navigation
  const observer = new MutationObserver(() => {
    const url = window.location.href;
    if (
      url.includes("/talent/hire/") &&
      (url.includes("/discover") ||
        url.includes("/manage") ||
        url.includes("/pipeline"))
    ) {
      setTimeout(addImportButton, 1000);
    }
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Listen for progress updates from background
  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === "batchProgress") {
      const progressBar = document.getElementById("sf-pipeline-progress-bar");
      const progressText = document.getElementById("sf-pipeline-progress-text");
      if (progressBar && progressText) {
        const pct = Math.round((message.current / message.total) * 100);
        progressBar.style.width = pct + "%";
        progressText.textContent = `Processing ${message.current} of ${message.total}: ${message.name} (${message.status})`;
      }
    }
  });
})();
