'use strict';

/**
 * @fileoverview Global state store and constants configuration for the task-tracker application.
 */

/**
 * List of roles permitted in workspaces.
 * @type {string[]}
 */
export const ROLE_RANK = Object.freeze({ Viewer: 0, Commenter: 1, Member: 2, Admin: 3, Owner: 4 });
export const ROLES = Object.keys(ROLE_RANK);
export const hasRole = (role, minimum) => ROLE_RANK[role] >= ROLE_RANK[minimum];

export const MAIN_WORKSPACE_ID = '11a82028-fc50-466a-a723-e002032cd9a6';
export const MAIN_OWNER_EMAIL = 'user01@test.local';
export const MAIN_POLICY_TITLE = '[規則] 主工作區協作與交接';
export const MAIN_DISCUSSION_DESCRIPTION_TEMPLATE = `問題／優化想法：
目前情況或影響：
希望改善的結果：`;

/**
 * Valid workflow statuses for a task.
 * @type {string[]}
 */
export const STATUSES = ['Todo', 'Doing', 'Review', 'Done'];

/**
 * The reactive global state store representing the logged-in user, active workspace, active task,
 * and workspace listings cached in session storage.
 * @type {Object}
 * @property {string|null} workspaceId - The ID of the currently selected workspace.
 * @property {string|null} workspaceName - The name of the currently selected workspace.
 * @property {string|null} taskId - The ID of the task currently being inspected.
 * @property {Array<Object>} globalWorkspaces - The list of active workspaces associated with the user email.
 * @property {string|null} userEmail - Getter/setter for the logged-in user's email cached in sessionStorage.
 * @property {string|null} userName - Getter/setter for the logged-in user's display name cached in sessionStorage.
 */
export const state = {
  profile: 'legacy',
  mainOwnerEmail: MAIN_OWNER_EMAIL,
  adminEmail: 'user09@test.local',
  loginHint: '預設帳號: user09@test.local / test1234',
  configLoaded: false,
  workspaceId: null,
  workspaceName: null,
  taskId: null,
  globalWorkspaces: [],

  /**
   * Retrieves the current user's email address from session storage.
   * @type {string|null}
   */
  get userEmail() {
    const value = sessionStorage.getItem('user_email');
    return value ? value.trim().toLowerCase() || null : null;
  },
  
  /**
   * Sets or removes the current user's email address in session storage.
   * @type {string|null}
   */
  set userEmail(val) {
    const value = val ? val.trim().toLowerCase() : '';
    if (value) sessionStorage.setItem('user_email', value);
    else sessionStorage.removeItem('user_email');
  },

  /**
   * Retrieves the current user's display name from session storage.
   * @type {string|null}
   */
  get userName() {
    return sessionStorage.getItem('user_name');
  },

  /**
   * Sets or removes the current user's display name in session storage.
   * @type {string|null}
   */
  set userName(val) {
    if (val) sessionStorage.setItem('user_name', val);
    else sessionStorage.removeItem('user_name');
  },

  /**
   * Clears the current active workspace, task, and clears sessionStorage cached values.
   * @return {void}
   */
  clear() {
    this.workspaceId = null;
    this.workspaceName = null;
    this.taskId = null;
    this.globalWorkspaces = [];
    sessionStorage.removeItem('user_email');
    sessionStorage.removeItem('user_name');
  }
};

export const applyRuntimeConfig = (cfg) => {
  if (!cfg || typeof cfg !== 'object') return;
  if (typeof cfg.profile === 'string' && cfg.profile) state.profile = cfg.profile;
  if (typeof cfg.mainOwnerEmail === 'string' && cfg.mainOwnerEmail) state.mainOwnerEmail = cfg.mainOwnerEmail;
  if (typeof cfg.adminEmail === 'string' && cfg.adminEmail) state.adminEmail = cfg.adminEmail;
  if (typeof cfg.loginHint === 'string' && cfg.loginHint) state.loginHint = cfg.loginHint;
  state.configLoaded = true;
};
