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
  // Per-candidate action data: url → { followUp:{date}, interview:{type,date,time}, note:{text} }
  const actionData = new Map();
  let currentModalUrl    = null;
  let currentModalAction = null; // 'followUp' | 'interview' | 'note'

  // ============================================
  // PIPELINE EXTRACTION
  // ============================================

  function extractPipelineCandidates() {
    // Primary: broad profile-link scan — works for all page layouts
    // (manage/all list view, Kanban, pipeline, discover)
    const byLinks = extractByProfileLinks();
    if (byLinks.length > 0) {
      debugLog("Found", byLinks.length, "candidates via profile link scan");
      return byLinks;
    }

    // Fallback: Kanban board columns (older page formats)
    const columns = findKanbanColumns();
    if (columns.length > 0) {
      debugLog("Found Kanban board with", columns.length, "columns");
      const candidates = [];
      for (const col of columns) {
        const stageName = extractColumnStageName(col.header);
        const cards = findCandidateCardsInColumn(col.element);
        for (const card of cards) {
          const c = extractCandidateFromPipelineCard(card, stageName);
          if (c) candidates.push(c);
        }
      }
      if (candidates.length > 0) return candidates;
    }

    debugLog("No pipeline candidates found");
    return [];
  }

  // Scan all talent profile links on the page and build candidates from their cards.
  // This strategy works regardless of page layout (list, Kanban, manage, discover).
  function extractByProfileLinks() {
    const seen = new Set();
    const candidates = [];

    const links = Array.from(document.querySelectorAll(
      'a[href*="/talent/profile/"], a[href*="/talent/hire/"][href*="/profile/"]'
    ));

    for (const link of links) {
      const url = link.href?.split("?")[0];
      if (!url || seen.has(url) || !url.includes("linkedin.com")) continue;
      seen.add(url);

      const card = findCardContainer(link);
      if (!card) continue;

      const name = extractCleanName(card, link);
      if (!name || name.length < 2) continue;

      const parts = name.trim().split(/\s+/);
      const firstName = parts[0] || "";
      const lastName = parts.slice(1).join(" ") || "";

      // Skip section headers like "Executives" — real names need at least two words
      if (!firstName || !lastName) continue;

      const stage = safeExtractStage(card);
      const headline = safeExtractHeadline(card, link);

      candidates.push({
        firstName,
        lastName,
        headline,
        linkedinUrl: url,
        linkedinStage: stage,
        salesforceStatus: mapStageToStatus(stage)
      });
    }

    return candidates;
  }

  // Walk up from a profile link to find its card/row container
  function findCardContainer(link) {
    let el = link.parentElement;
    for (let depth = 0; depth < 12; depth++) {
      if (!el || el === document.body) break;
      const tag = el.tagName;
      const role = el.getAttribute("role");
      if (
        tag === "LI" ||
        tag === "ARTICLE" ||
        role === "listitem" ||
        role === "article" ||
        el.dataset?.entityUrn ||
        el.dataset?.memberId ||
        el.dataset?.testSearchResult !== undefined ||
        (el.offsetHeight > 60 &&
          el.querySelectorAll('a[href*="linkedin.com"]').length >= 1)
      ) {
        return el;
      }
      el = el.parentElement;
    }
    // Last resort: walk up until container is tall enough to be a card
    let fallback = link.parentElement;
    while (fallback && fallback.offsetHeight < 60 && fallback !== document.body) {
      fallback = fallback.parentElement;
    }
    return fallback || link.parentElement;
  }

  // Remove professional credential suffixes (WMCP®, CFP®, MBA, ChFC, etc.)
  function cleanCredentials(name) {
    if (!name) return "";
    return name
      .replace(/[,·•]\s*(?:[A-Z]{2,}[®™°]?\s*)+.*$/, "")
      .replace(/\s+(?:[A-Z]{2,}[®™°]\s*)+$/, "")
      .trim() || name.split(",")[0].trim();
  }

  function extractCleanName(card, link) {
    const fromLink = cleanCredentials(link.textContent.trim());
    if (fromLink.length >= 2 && fromLink.length <= 80) return fromLink;

    for (const sel of ["h3", "h4", "h2", '[class*="name"]', "strong"]) {
      const el = card.querySelector(sel);
      if (!el) continue;
      const text = cleanCredentials(el.textContent.trim());
      if (
        text.length >= 2 &&
        text.length <= 80 &&
        !text.includes("Triggers") &&
        !text.includes("dropdown")
      ) {
        return text;
      }
    }
    return "";
  }

  // Extract stage text without picking up button/dropdown text.
  // LinkedIn's "Change stage" button has long text like "Triggers a dropdown..."
  // so we skip any text nodes that live inside interactive ancestors.
  function safeExtractStage(card) {
    const stageWords = new Set([
      "uncontacted", "contacted", "responded", "screening",
      "interview", "interviewing", "offer", "hired", "archived",
      "rejected", "not a fit", "withdrawn", "prospect", "phone screen", "new"
    ]);

    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      let ancestor = node.parentElement;
      let inInteractive = false;
      while (ancestor && ancestor !== card) {
        const t = ancestor.tagName;
        if (t === "BUTTON" || t === "A" || ancestor.getAttribute("role") === "button") {
          inInteractive = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (inInteractive) continue;
      if (stageWords.has(node.textContent.trim().toLowerCase())) {
        return node.textContent.trim();
      }
    }
    return "uncontacted";
  }

  function safeExtractHeadline(card, link) {
    const selectors = [
      '[class*="headline"]', '[class*="subtitle"]',
      '[class*="occupation"]', '[class*="position"]', '[class*="title"]'
    ];
    for (const sel of selectors) {
      const el = card.querySelector(sel);
      if (!el || el === link) continue;
      const text = el.textContent.trim();
      if (
        text.length > 3 &&
        text.length < 200 &&
        !text.includes("Triggers") &&
        !text.includes("dropdown") &&
        !text.includes("Change stage")
      ) {
        return text;
      }
    }
    return "";
  }

  // --- Kanban fallback helpers (kept for older page formats) ---

  function findKanbanColumns() {
    const columns = [];
    const columnSelectors = [
      '[class*="pipeline-column"]', '[class*="kanban-column"]',
      '[class*="stage-column"]', '[data-test*="pipeline-column"]', '[role="group"]'
    ];
    for (const selector of columnSelectors) {
      const els = document.querySelectorAll(selector);
      if (els.length >= 2) {
        for (const el of els) {
          const header = el.querySelector('h2, h3, h4, [class*="header"], [class*="title"]');
          columns.push({ element: el, header });
        }
        return columns;
      }
    }
    const containers = document.querySelectorAll('[class*="board"], [class*="pipeline"], [class*="kanban"]');
    for (const container of containers) {
      if (container.children.length >= 2) {
        let hasLinks = false;
        for (const child of container.children) {
          if (child.querySelector('a[href*="/talent/profile/"]')) { hasLinks = true; break; }
        }
        if (hasLinks) {
          for (const child of container.children) {
            columns.push({ element: child, header: child.querySelector('h2, h3, h4') });
          }
          return columns;
        }
      }
    }
    return columns;
  }

  function extractColumnStageName(headerEl) {
    if (!headerEl) return "Unknown";
    return headerEl.textContent.trim().replace(/\s*\(\d+\)\s*$/, "").trim();
  }

  function findCandidateCardsInColumn(columnEl) {
    const cards = columnEl.querySelectorAll('a[href*="/talent/profile/"], a[href*="/talent/hire/"]');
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
      if (depth >= 5 || !el || el === columnEl) cardElements.add(link.parentElement);
    }
    return Array.from(cardElements);
  }

  function extractCandidateFromPipelineCard(card, stageName) {
    const profileLink = card.querySelector('a[href*="/talent/profile/"], a[href*="/talent/hire/"]');
    if (!profileLink) return null;
    const linkedinUrl = profileLink.href.split("?")[0];
    const name = extractCleanName(card, profileLink);
    if (!name || name.length < 2) return null;
    const parts = name.split(/\s+/).filter((p) => p.length > 0);
    return {
      firstName: parts[0] || "",
      lastName: parts.slice(1).join(" ") || "",
      headline: safeExtractHeadline(card, profileLink),
      linkedinUrl,
      linkedinStage: stageName,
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
    actionData.clear();
    currentModalUrl    = null;
    currentModalAction = null;

    const panel = document.createElement("div");
    panel.id = "sf-pipeline-panel";

    let tableRows = "";
    for (const c of candidates) {
      const key = c.linkedinUrl;
      tableRows += `
        <tr class="sf-pipeline-row sf-pipeline-row--selected" data-url="${escapeHtml(key)}">
          <td><input type="checkbox" class="sf-pipeline-cb" data-url="${escapeHtml(key)}" checked></td>
          <td class="sf-name-cell">${escapeHtml(c.firstName)} ${escapeHtml(c.lastName)}</td>
          <td class="sf-stage-cell">${escapeHtml(c.linkedinStage)}</td>
          <td class="sf-action-cell"><input type="checkbox" class="sf-action-cb sf-followup-cb" data-url="${escapeHtml(key)}" title="Schedule Follow-Up Call"></td>
          <td class="sf-action-cell"><input type="checkbox" class="sf-action-cb sf-interview-cb" data-url="${escapeHtml(key)}" title="Schedule Interview"></td>
          <td class="sf-action-cell"><input type="checkbox" class="sf-action-cb sf-note-cb"      data-url="${escapeHtml(key)}" title="Create Note"></td>
        </tr>
      `;
      selectedCandidates.set(key, c);
    }

    panel.innerHTML = `
      <div class="sf-pipeline-panel-header">
        <h3>Import to Salesforce</h3>
        <p class="sf-pipeline-project">${escapeHtml(projectName)} · ${candidates.length} found on page</p>
        <button id="sf-pipeline-close" class="sf-pipeline-close-btn">&times;</button>
      </div>
      <div class="sf-pipeline-table-wrapper">
        <table class="sf-pipeline-table">
          <thead>
            <tr>
              <th title="Select / deselect all"><input type="checkbox" id="sf-pipeline-select-all" checked title="Select all"></th>
              <th>Name</th>
              <th>Stage</th>
              <th class="sf-action-th" title="Schedule Follow-Up Call">📞</th>
              <th class="sf-action-th" title="Schedule Interview">🎯</th>
              <th class="sf-action-th" title="Create Note">📝</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>

      <!-- Per-candidate action modal — floats over the panel, opened when a 📞/🎯/📝 checkbox is checked -->
      <div id="sf-action-modal" class="sf-action-modal" style="display:none">
        <div class="sf-action-modal-box">
          <p id="sf-modal-title" class="sf-modal-title"></p>
          <p id="sf-modal-candidate" class="sf-modal-candidate"></p>
          <div id="sf-modal-body" class="sf-modal-body"></div>
          <div class="sf-modal-btns">
            <button id="sf-modal-save"   class="sf-modal-btn-save">Save</button>
            <button id="sf-modal-cancel" class="sf-modal-btn-cancel">Cancel</button>
          </div>
        </div>
      </div>

      <div class="sf-pipeline-footer">
        <span id="sf-pipeline-count">${candidates.length} of ${candidates.length} selected</span>
        <button id="sf-pipeline-import">Import Selected</button>
      </div>
    `;

    document.body.appendChild(panel);

    // Event handlers
    document
      .getElementById("sf-pipeline-close")
      .addEventListener("click", removePanel);

    // Select-all: toggle candidate selection; clears action data for deselected rows
    document
      .getElementById("sf-pipeline-select-all")
      .addEventListener("change", (e) => {
        for (const cb of panel.querySelectorAll(".sf-pipeline-cb")) {
          cb.checked = e.target.checked;
          const row = cb.closest(".sf-pipeline-row");
          const url = cb.dataset.url;
          const candidate = candidates.find((c) => c.linkedinUrl === url);
          if (e.target.checked && candidate) {
            selectedCandidates.set(url, candidate);
            if (row) {
              row.classList.add("sf-pipeline-row--selected");
              row.querySelectorAll(".sf-action-cb").forEach((a) => (a.disabled = false));
            }
          } else {
            selectedCandidates.delete(url);
            actionData.delete(url);
            if (row) {
              row.classList.remove("sf-pipeline-row--selected");
              row.querySelectorAll(".sf-action-cb").forEach((a) => {
                a.checked  = false;
                a.disabled = true;
              });
            }
          }
        }
        updatePipelineCount();
      });

    // Unified change handler
    panel.addEventListener("change", (e) => {
      const url = e.target.dataset.url;

      // Main candidate checkbox
      if (e.target.classList.contains("sf-pipeline-cb")) {
        const row = e.target.closest(".sf-pipeline-row");
        const candidate = candidates.find((c) => c.linkedinUrl === url);
        if (e.target.checked && candidate) {
          selectedCandidates.set(url, candidate);
          if (row) {
            row.classList.add("sf-pipeline-row--selected");
            row.querySelectorAll(".sf-action-cb").forEach((a) => (a.disabled = false));
          }
        } else {
          selectedCandidates.delete(url);
          actionData.delete(url);
          if (row) {
            row.classList.remove("sf-pipeline-row--selected");
            row.querySelectorAll(".sf-action-cb").forEach((a) => {
              a.checked  = false;
              a.disabled = true;
            });
          }
        }
        updatePipelineCount();
        return;
      }

      // Action checkboxes — open a modal when checked, clear data when unchecked
      if (e.target.classList.contains("sf-action-cb")) {
        const row   = e.target.closest(".sf-pipeline-row");
        const name  = row?.querySelector(".sf-name-cell")?.textContent || "Candidate";
        let actionType = "followUp";
        if (e.target.classList.contains("sf-interview-cb")) actionType = "interview";
        else if (e.target.classList.contains("sf-note-cb"))  actionType = "note";

        if (e.target.checked) {
          openActionModal(url, actionType, name, e.target);
        } else {
          const existing = actionData.get(url) || {};
          delete existing[actionType];
          if (Object.keys(existing).length === 0) actionData.delete(url);
          else actionData.set(url, existing);
          updateActionIndicator(url, actionType, false);
        }
        return;
      }
    });

    document
      .getElementById("sf-pipeline-import")
      .addEventListener("click", handlePipelineImport);

    document.getElementById("sf-modal-save")  ?.addEventListener("click", saveActionModal);
    document.getElementById("sf-modal-cancel")?.addEventListener("click", () => closeActionModal(true));
  }

  // Open a modal for a specific candidate+action when their checkbox is checked
  function openActionModal(url, actionType, candidateName, triggerCheckbox) {
    currentModalUrl    = url;
    currentModalAction = actionType;

    const modal = document.getElementById("sf-action-modal");
    if (!modal) return;

    document.getElementById("sf-modal-candidate").textContent = candidateName;

    const tomorrow = (() => {
      const t = new Date(); t.setDate(t.getDate() + 1);
      return t.toISOString().split("T")[0];
    })();

    const existing = actionData.get(url)?.[actionType];

    if (actionType === "followUp") {
      document.getElementById("sf-modal-title").textContent = "📞 Schedule Follow-Up Call";
      document.getElementById("sf-modal-body").innerHTML = `
        <div class="sf-modal-field">
          <label class="sf-modal-label">Date</label>
          <input type="date" id="sf-modal-fu-date" class="sf-modal-input" value="${existing?.date || tomorrow}">
        </div>`;
    } else if (actionType === "interview") {
      const sel = (v) => (existing?.type === v ? " selected" : "");
      document.getElementById("sf-modal-title").textContent = "🎯 Schedule Interview";
      document.getElementById("sf-modal-body").innerHTML = `
        <div class="sf-modal-field">
          <label class="sf-modal-label">Type</label>
          <select id="sf-modal-iv-type" class="sf-modal-input">
            <option value="Ci-First"${sel("Ci-First")}>Ci-First</option>
            <option value="Align-2nd"${sel("Align-2nd")}>Align-2nd</option>
            <option value="Plan-3rd"${sel("Plan-3rd")}>Plan-3rd</option>
            <option value="Present-4th"${sel("Present-4th")}>Present-4th</option>
            <option value="Optional-5th"${sel("Optional-5th")}>Optional-5th</option>
          </select>
        </div>
        <div class="sf-modal-field">
          <label class="sf-modal-label">Date</label>
          <input type="date" id="sf-modal-iv-date" class="sf-modal-input" value="${existing?.date || tomorrow}">
        </div>
        <div class="sf-modal-field">
          <label class="sf-modal-label">Time</label>
          <input type="time" id="sf-modal-iv-time" class="sf-modal-input" value="${existing?.time || "10:00"}">
        </div>`;
    } else {
      document.getElementById("sf-modal-title").textContent = "📝 Create Note";
      document.getElementById("sf-modal-body").innerHTML = `
        <div class="sf-modal-field">
          <textarea id="sf-modal-note-text" class="sf-modal-input sf-modal-textarea"
            placeholder="Enter note for this candidate...">${escapeHtml(existing?.text || "")}</textarea>
        </div>`;
    }

    modal._triggerCheckbox = triggerCheckbox;
    modal.style.display = "flex";
  }

  // Save the modal data and mark the row indicator
  function saveActionModal() {
    if (!currentModalUrl || !currentModalAction) return;

    const existing = actionData.get(currentModalUrl) || {};
    let saved = false;

    if (currentModalAction === "followUp") {
      const date = document.getElementById("sf-modal-fu-date")?.value;
      if (date) { existing.followUp = { date }; saved = true; }
    } else if (currentModalAction === "interview") {
      const type = document.getElementById("sf-modal-iv-type")?.value || "Ci-First";
      const date = document.getElementById("sf-modal-iv-date")?.value;
      const time = document.getElementById("sf-modal-iv-time")?.value || "10:00";
      if (date) { existing.interview = { type, date, time }; saved = true; }
    } else {
      const text = document.getElementById("sf-modal-note-text")?.value.trim();
      if (text) { existing.note = { text }; saved = true; }
    }

    if (saved) {
      actionData.set(currentModalUrl, existing);
      updateActionIndicator(currentModalUrl, currentModalAction, true);
      closeActionModal(false);
    } else {
      closeActionModal(true); // No data entered — treat as cancel
    }
  }

  // Close the modal; if cancelled, uncheck the trigger checkbox and clear stored data
  function closeActionModal(cancelled) {
    const modal = document.getElementById("sf-action-modal");
    if (modal) {
      if (cancelled && modal._triggerCheckbox) {
        modal._triggerCheckbox.checked = false;
        const url = currentModalUrl;
        const actionType = currentModalAction;
        if (url && actionType) {
          const existing = actionData.get(url) || {};
          delete existing[actionType];
          if (Object.keys(existing).length === 0) actionData.delete(url);
          else actionData.set(url, existing);
        }
      }
      modal.style.display = "none";
      modal._triggerCheckbox = null;
    }
    currentModalUrl    = null;
    currentModalAction = null;
  }

  // Highlight the action cell when data is saved (blue tint = set, normal = cleared)
  function updateActionIndicator(url, actionType, isSet) {
    const cbClass =
      actionType === "followUp"  ? "sf-followup-cb"  :
      actionType === "interview" ? "sf-interview-cb" : "sf-note-cb";
    const cb = document.querySelector(`.${cbClass}[data-url="${CSS.escape(url)}"]`);
    const cell = cb?.closest("td");
    if (cell) cell.classList.toggle("sf-action-set", isSet);
  }

  function updatePipelineCount() {
    const countEl = document.getElementById("sf-pipeline-count");
    if (countEl) {
      const total = document.querySelectorAll(".sf-pipeline-cb").length;
      countEl.textContent = `${selectedCandidates.size} of ${total} selected`;
    }
  }

  function removePanel() {
    const panel = document.getElementById("sf-pipeline-panel");
    if (panel) panel.remove();
  }

  async function handlePipelineImport() {
    // Build candidate list — each carries its own action data from the per-candidate modals
    const candidates = Array.from(selectedCandidates.values()).map((c) => {
      const actions = actionData.get(c.linkedinUrl) || {};
      return {
        firstName:      c.firstName,
        lastName:       c.lastName,
        headline:       c.headline || "",
        linkedinUrl:    c.linkedinUrl,
        status:         c.salesforceStatus,
        needsFollowUp:  !!actions.followUp,
        followUpDate:   actions.followUp?.date  || "",
        needsInterview: !!actions.interview,
        interviewType:  actions.interview?.type || "Ci-First",
        interviewDate:  actions.interview?.date || "",
        interviewTime:  actions.interview?.time || "10:00",
        needsNote:      !!actions.note,
        noteText:       actions.note?.text       || ""
      };
    });

    if (candidates.length === 0) return;

    if (candidates.length > 50) {
      if (!confirm(`You are about to import ${candidates.length} candidates. Continue?`)) {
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
      const modal = panel.querySelector(".sf-action-modal");
      if (modal) modal.style.display = "none";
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
      let extras = "";
      if (r.followUpCreated)  extras += " \ud83d\udcde";
      if (r.interviewCreated) extras += " \ud83c\udfaf";
      if (r.noteCreated)      extras += " \ud83d\udcdd";
      html += `<div class="sf-result-row">${icon} ${escapeHtml(r.name)}${extras}</div>`;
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
