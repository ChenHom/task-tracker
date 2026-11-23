'use strict';

import { api } from '../api.js';
import { state } from '../state.js';
import { navigate } from '../router.js';
import { syncGlobalWorkspaces } from '../sidebar.js';
import { el, showError, formatTime } from '../utils.js';

/**
 * Controller representation for the Workspaces listing and creation View.
 * @type {Object}
 */
export const WorkspacesView = {
  /**
   * Renders the workspaces viewport, loads the workspaces, and binds creation event handlers.
   * @param {HTMLElement} container - The DOM container element where the page is rendered.
   * @returns {Promise<void>}
   */
  async render(container) {
    container.innerHTML = `
      <div class="sketch-box ws-create-container">
        <h2 class="ws-create-title">建立工作區 (Workspace)</h2>
        <form id="create-ws-form" class="ws-create-form">
          <input type="text" id="ws-name-input" placeholder="例如: 個人專案 / 團隊工作區" required>
          <button type="submit">建立工作區</button>
        </form>
        <p id="ws-error" class="error" style="display: none; margin-top: 1rem;"></p>
      </div>

      <h2 class="red-pen-underline ws-list-header">我的工作區列表</h2>
      <label class="archive-toggle"><input type="checkbox" id="show-archived-workspaces"> 顯示已封存</label>
      <div id="ws-list-container" class="ws-list-grid">
        <!-- 卡片列表動態載入 -->
      </div>
      <div id="ws-pagination" class="pagination-container"></div>
    `;

    let currentPage = 1;
    const itemsPerPage = 8;
    let workspacesData = [];

    /**
     * Internal helper to render the current page of workspaces and pagination controls.
     * @returns {void}
     */
    function renderPage() {
      const list = document.getElementById('ws-list-container');
      const pagination = document.getElementById('ws-pagination');
      if (!list) return;

      list.textContent = '';
      if (pagination) pagination.textContent = '';

      const showArchived = document.getElementById('show-archived-workspaces')?.checked;
      const visibleData = workspacesData.filter(row => (row.status || '').toLowerCase() === 'active' || showArchived);
      if (visibleData.length === 0) {
        list.appendChild(el('p', { class: 'muted ws-empty-text' }, '（尚無 workspace，請於上方建立新工作區）'));
        return;
      }

      // Calculate pagination indices
      const startIndex = (currentPage - 1) * itemsPerPage;
      const endIndex = Math.min(startIndex + itemsPerPage, workspacesData.length);
      const pageItems = visibleData.slice(startIndex, Math.min(startIndex + itemsPerPage, visibleData.length));

      for (const row of pageItems) {
        const statusLower = row.status ? row.status.toLowerCase() : '';
        let cardClass = 'sketch-box task-card workspace-card';
        if (statusLower === 'archived') {
          cardClass += ' status-archived';
        } else if (statusLower === 'deleted') {
          cardClass += ' status-deleted';
        }
        const card = el('div', {
          class: cardClass,
          'data-short-id': `::${row.workspace_id.split('-')[0]}`
        });
        
        const title = el('h3', { class: 'ws-card-title' });
        
        // Status dot class mapping
        let dotClass = 'ws-status-dot';
        if (statusLower === 'active') {
          dotClass += ' active';
        } else if (statusLower === 'archived') {
          dotClass += ' archived';
        } else {
          dotClass += ' deleted';
        }
        const dot = el('span', { class: dotClass, title: row.status });
        
        title.appendChild(dot);
        title.appendChild(document.createTextNode(row.name));
        card.appendChild(title);

        const bodyContent = el('div', { class: 'ws-card-body' });
        if (statusLower === 'active') {
          const userEmail = state.userEmail;
          const archiveManagers = [state.mainOwnerEmail || 'user01@test.local', state.adminEmail || 'user09@test.local'];
          if (archiveManagers.includes(userEmail)) {
            const archiveBtn = el('button', {
              class: 'btn-danger ws-archive-btn',
              type: 'button'
            }, '封存');
            archiveBtn.addEventListener('click', async (e) => {
              e.stopPropagation();
              if (confirm(`確定要封存工作區「${row.name}」嗎？封存後將無法修改任務與成員。`)) {
                try {
                  await api(`/api/workspaces/${encodeURIComponent(row.workspace_id)}/archive`, { method: 'POST' });
                  await syncGlobalWorkspaces();
                  await load();
                } catch (err) {
                  alert(err.message || '封存失敗');
                }
              }
            });
            bodyContent.appendChild(archiveBtn);
          }
        } else if (statusLower === 'archived') {
          bodyContent.appendChild(el('span', { class: 'muted ws-status-tag' }, '已封存'));
        } else if (statusLower === 'deleted') {
          bodyContent.appendChild(el('span', { class: 'muted ws-status-tag' }, '已刪除'));
        }
        card.appendChild(bodyContent);

        const footer = el('div', { class: 'ws-card-footer muted' }, formatTime(row.created_at));
        card.appendChild(footer);

        card.addEventListener('click', (e) => {
          if (statusLower === 'deleted') {
            alert('此工作區已被刪除，無法進入。');
            return;
          }

          // Check if clicked the ::before pseudo-element in the top-left area
          const rect = card.getBoundingClientRect();
          const isClickOnPseudo = (
            e.clientX >= rect.left + 8 &&
            e.clientX <= rect.left + 95 &&
            e.clientY >= rect.top + 5 &&
            e.clientY <= rect.top + 28
          );

          if (isClickOnPseudo) {
            e.stopPropagation();
            e.preventDefault();

            // Remove any existing task action popup
            const oldPopup = document.getElementById('task-action-popup');
            if (oldPopup) oldPopup.remove();

            const popup = el('div', {
              id: 'task-action-popup',
              class: 'task-action-popup'
            });
            popup.style.left = `${e.pageX}px`;
            popup.style.top = `${e.pageY}px`;

            const openBtn = el('button', { type: 'button', class: 'btn-secondary' }, '開啟');
            openBtn.onclick = () => {
              state.workspaceId = row.workspace_id;
              state.workspaceName = row.name;
              navigate('#/tasks');
              popup.remove();
            };

            const shareBtn = el('button', { type: 'button', class: 'btn-secondary' }, '分享');
            shareBtn.onclick = async () => {
              const shareUrl = `${window.location.origin}${window.location.pathname}#/workspaces`;
              try {
                await navigator.clipboard.writeText(shareUrl);
                alert('分享連結已複製到剪貼簿！');
              } catch (err) {
                alert(`分享連結：${shareUrl}`);
              }
              popup.remove();
            };

            const copyIdBtn = el('button', { type: 'button', class: 'btn-secondary' }, '複製 id');
            copyIdBtn.onclick = async () => {
              try {
                await navigator.clipboard.writeText(row.workspace_id);
                alert('工作區 ID 已複製到剪貼簿！');
              } catch (err) {
                alert(`工作區 ID：${row.workspace_id}`);
              }
              popup.remove();
            };

            popup.appendChild(openBtn);
            popup.appendChild(shareBtn);
            popup.appendChild(copyIdBtn);
            document.body.appendChild(popup);

            const closeHandler = (clickEv) => {
              if (!popup.contains(clickEv.target)) {
                popup.remove();
                document.removeEventListener('click', closeHandler);
              }
            };
            setTimeout(() => {
              document.addEventListener('click', closeHandler);
            }, 0);
            return;
          }

          state.workspaceId = row.workspace_id;
          state.workspaceName = row.name;
          navigate('#/tasks');
        });
        list.appendChild(card);
      }

      // Render pagination controls if total items exceed itemsPerPage
      const totalPages = Math.ceil(visibleData.length / itemsPerPage);
      if (totalPages > 1) {
        // Prev button
        const prevBtn = el('button', { class: 'pagination-btn', type: 'button' }, '上一頁');
        if (currentPage === 1) {
          prevBtn.disabled = true;
        } else {
          prevBtn.addEventListener('click', () => {
            currentPage--;
            renderPage();
          });
        }
        pagination.appendChild(prevBtn);

        // Page number buttons
        for (let p = 1; p <= totalPages; p++) {
          const pageBtn = el('button', { class: 'pagination-btn', type: 'button' }, String(p));
          if (p === currentPage) {
            pageBtn.classList.add('active');
          } else {
            pageBtn.addEventListener('click', () => {
              currentPage = p;
              renderPage();
            });
          }
          pagination.appendChild(pageBtn);
        }

        // Next button
        const nextBtn = el('button', { class: 'pagination-btn', type: 'button' }, '下一頁');
        if (currentPage === totalPages) {
          nextBtn.disabled = true;
        } else {
          nextBtn.addEventListener('click', () => {
            currentPage++;
            renderPage();
          });
        }
        pagination.appendChild(nextBtn);
      }
    }

    /**
     * Internal async helper to load workspaces list from the API.
     * @returns {Promise<void>}
     */
    async function load() {
      const list = document.getElementById('ws-list-container');
      const pagination = document.getElementById('ws-pagination');
      if (!list) return;
      list.textContent = '載入中...';
      if (pagination) pagination.textContent = '';
      try {
        workspacesData = await api('/api/workspaces');
        renderPage();
      } catch (err) {
        showError('ws-error', err);
      }
    }

    document.getElementById('create-ws-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = document.getElementById('ws-name-input').value;
      try {
        await api('/api/workspaces', { method: 'POST', body: { name } });
        document.getElementById('ws-name-input').value = '';
        await syncGlobalWorkspaces();
        await load();
      } catch (err) {
        showError('ws-error', err);
      }
    });
    document.getElementById('show-archived-workspaces')?.addEventListener('change', () => { currentPage = 1; renderPage(); });

    load();
  }
};
