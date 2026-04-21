// ==UserScript==
// @id             iitc-plugin-battle-beacon-recorder@otus-scops
// @name           IITC Plugin: Battle Beacon Recorder
// @category       Info
// @version        0.4.3
// @namespace      https://github.com/otus-scops/iitc-plugin
// @description    Record Battle Beacon results from COMM and display stats.
// @downloadURL    https://github.com/otus-scops/iitc-plugin-battle-beacon-recorder/raw/refs/heads/main/iitc-plugin-battle-beacon-recorder.user.js
// @updateURL      https://github.com/otus-scops/iitc-plugin-battle-beacon-recorder/raw/refs/heads/main/iitc-plugin-battle-beacon-recorder.user.js
// @include        https://*.ingress.com/*
// @include        http://*.ingress.com/*
// @match          https://*.ingress.com/*
// @match          http://*.ingress.com/*
// @grant          none
// ==/UserScript==

/**
 * Copyright 2025 otus-scops
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

(function () {
  "use strict";

  const wrapper = function (plugin_info) {
    // ensure plugin framework is there, even if iitc is not yet loaded
    if (typeof window.plugin !== "function") {
      window.plugin = function () {};
    }

    plugin_info.buildName = "iitc-ja-battle-beacon-recorder";
    plugin_info.dateTimeVersion = "202604180758";
    plugin_info.pluginId = "battle-beacon-recorder";

    // PLUGIN START ////////////////////////////////////////////////////////

    if (typeof window.plugin.battleBeaconRecorder === "undefined") {
      window.plugin.battleBeaconRecorder = {};
    }
    const self = window.plugin.battleBeaconRecorder;

    // --- 定数 ---
    const DB_NAME = "BattleBeaconDB";
    const DB_VERSION = 2;
    const STORE_NAME = "results";

    // --- グローバル変数 ---
    let db = null; // IndexedDB instance
    let worker = null;
    self.layerGroup = null; // Marker layer

    // --- 設定値 ---
    const PREFS_KEY = "plugin-battle-beacon-recorder-prefs";
    const DEFAULT_OPTIONS = {
      autoRecord: true,
      markerOpacity: 0.8,
      hideOldMarkers: false,
      hideOldMarkersMinutes: 1440,
      hideFinishedMarkers: false,
    };
    self.options = Object.assign({}, DEFAULT_OPTIONS);

    self.loadOptions = function() {
        try {
            const saved = JSON.parse(localStorage.getItem(PREFS_KEY));
            if (saved) {
                Object.assign(self.options, saved);
            }
        } catch (e) {
            console.error("[BattleBeacon] fetch options error", e);
        }
    };
    self.loadOptions();

    self.saveOptions = function() {
        try {
            localStorage.setItem(PREFS_KEY, JSON.stringify(self.options));
            self.refreshLayer(); // 設定変更時はレイヤーを再描画する
        } catch (e) {
            console.error("[BattleBeacon] save options error", e);
        }
    };

    // --- Web Worker Code ---
    const workerCode = `
      const DB_NAME = "${DB_NAME}";
      const DB_VERSION = ${DB_VERSION};
      const STORE_NAME = "${STORE_NAME}";
      let db;

      // DB初期化 (Worker側)
      function openDB() {
        return new Promise((resolve, reject) => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = function(event) {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
              store.createIndex("timestamp", "timestamp", { unique: false });
              store.createIndex("portalGuid", "portalGuid", { unique: false });
              store.createIndex("lat", "lat", { unique: false });
              store.createIndex("lng", "lng", { unique: false });
            }
          };
          request.onsuccess = function(event) {
            db = event.target.result;
            resolve(db);
          };
          request.onerror = function(event) {
            reject("Database error: " + event.target.errorCode);
          };
        });
      }

      // 重複チェック関数
      // 指定されたレコードと「ほぼ同時刻」「同じポータル」「同じ内容」のデータがDBにあるか確認する
      function checkDuplicateInDB(db, rec) {
        return new Promise((resolve) => {
            const tx = db.transaction([STORE_NAME], "readonly");
            const store = tx.objectStore(STORE_NAME);
            const index = store.index("timestamp");

            // タイムスタンプの許容誤差 (ms)
            const range = IDBKeyRange.bound(rec.timestamp - 5000, rec.timestamp + 5000);
            const request = index.getAll(range);

                request.onsuccess = function(e) {
                    const results = e.target.result;
                    const isDup = results.some(existing => {
                        if (existing.id === rec.id) return false;

                        let portalMatch = false;
                        if (existing.portalGuid && rec.portalGuid) {
                            portalMatch = (existing.portalGuid === rec.portalGuid);
                        } else {
                            const EPSILON = 0.000005;
                            const latDiff = Math.abs(existing.lat - rec.lat);
                            const lngDiff = Math.abs(existing.lng - rec.lng);
                            portalMatch = (latDiff < EPSILON && lngDiff < EPSILON);
                        }

                        return portalMatch &&
                               existing.type === rec.type &&
                               existing.category === rec.category &&
                               existing.faction === rec.faction &&
                               existing.deployer === rec.deployer;
                    });
                    resolve(isDup);
                };
                request.onerror = () => resolve(false);
            });
      }

      // ログ解析と保存
      async function processCommData(data) {
        if (!db) db = await openDB();

        // 1. パースして候補リストを作成
        const candidates = [];
        const regexWin = /^(Enlightened|Resistance|Neutral) won a (CAT-[IV]+) (Rare|Very Rare) Battle Beacon on(?: your)?/;
        const regexDeploy = /deployed a (Rare|Very Rare) Battle Beacon on(?: your)?/;

        for (const msg of data) {
          const guid = msg[0];
          const timestamp = msg[1];
          const commData = msg[2];

          let textArray = null;
          if (Array.isArray(commData)) {
            textArray = commData;
          } else if (typeof commData === 'object' && commData !== null) {
            if (commData.plext && Array.isArray(commData.plext.markup)) {
              textArray = commData.plext.markup;
            } else if (Array.isArray(commData.markup)) {
              textArray = commData.markup;
            }
          }

          if (!textArray) continue;

          let fullText = "";
          let portalData = null;
          let agentName = null;
          let agentFaction = null;

          textArray.forEach(part => {
            if (!Array.isArray(part) || part.length < 2) return;
            const type = part[0];
            const data = part[1];
            let textContent = "";
            if (typeof data === 'string') {
                textContent = data;
            } else if (data && typeof data === 'object' && data.plain) {
                textContent = data.plain;
            }
            fullText += textContent;
            if (type === 'PORTAL') {
                portalData = data;
            } else if (type === 'PLAYER') {
                agentName = data.plain || textContent;
                agentFaction = data.team; // 'RESISTANCE', 'ENLIGHTENED', etc.
            }
          });

          if (!portalData) continue;

          const matchWin = fullText.match(regexWin);
          const matchDeploy = fullText.match(regexDeploy);

          if (matchWin) {
            candidates.push({
              id: guid,
              timestamp: timestamp,
              type: "result",
              faction: matchWin[1],
              category: matchWin[2],
              rarity: matchWin[3],
              portalName: portalData.name,
              portalGuid: portalData.guid,
              lat: portalData.latE6 / 1e6,
              lng: portalData.lngE6 / 1e6
            });
          } else if (matchDeploy) {
            candidates.push({
              id: guid,
              timestamp: timestamp,
              type: "deploy",
              deployer: agentName,
              deployerFaction: agentFaction,
              rarity: matchDeploy[1],
              portalName: portalData.name,
              portalGuid: portalData.guid,
              lat: portalData.latE6 / 1e6,
              lng: portalData.lngE6 / 1e6
            });
          }
        }

        if (candidates.length === 0) return [];

        // 2. 重複チェックと保存リストの作成
        const recordsToSave = [];

        for (const rec of candidates) {
            const isDupDB = await checkDuplicateInDB(db, rec);
            if (isDupDB) continue;

            const isDupBatch = recordsToSave.some(saved => {
                 let portalMatch = false;
                 if (saved.portalGuid && rec.portalGuid) {
                     portalMatch = (saved.portalGuid === rec.portalGuid);
                 } else {
                     const EPSILON = 0.000005;
                     portalMatch = (Math.abs(saved.lat - rec.lat) < EPSILON && Math.abs(saved.lng - rec.lng) < EPSILON);
                 }
                 return portalMatch &&
                        saved.type === rec.type &&
                        saved.category === rec.category &&
                        saved.faction === rec.faction &&
                        saved.deployer === rec.deployer &&
                        Math.abs(saved.timestamp - rec.timestamp) < 5000;
            });

            if (!isDupBatch) {
                recordsToSave.push(rec);
            }
        }

        if (recordsToSave.length === 0) return [];

        // 3. 一括保存
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME], "readwrite");
            const store = tx.objectStore(STORE_NAME);

            recordsToSave.forEach(r => store.put(r));

            tx.oncomplete = () => resolve(recordsToSave);
            tx.onerror = (e) => reject(e);
        });
      }

      // メッセージ処理キュー（順次実行して競合を防ぐ）
      let processingChain = Promise.resolve();

      self.addEventListener('message', function(e) {
        const { cmd, data } = e.data;
        if (cmd === 'processComm') {
          // 前の処理が終わってから次を実行する
          processingChain = processingChain.then(async () => {
            try {
              const added = await processCommData(data);
              if (added.length > 0) {
                self.postMessage({ type: 'recordsAdded', count: added.length });
              }
            } catch (err) {
              console.error("Worker Error:", err);
            }
          });
        }
      });
    `;

    /**
     * Workerのセットアップ
     */
    self.setupWorker = function () {
      try {
        const blob = new Blob([workerCode], { type: "text/javascript" });
        const w = new Worker(window.URL.createObjectURL(blob));
        w.addEventListener("message", self.onWorkerMessage);
        return w;
      } catch (e) {
        console.error("[BattleBeacon] Failed to setup worker:", e);
        return null;
      }
    };

    /**
     * Workerからのメッセージハンドラ
     */
    self.onWorkerMessage = function (e) {
      if (e.data.type === "recordsAdded") {
        console.log(
          `[BattleBeacon] ${e.data.count} new records added via Worker.`,
        );
        self.refreshLayer();
      }
    };

    /**
     * メインスレッド側でのIndexedDB接続
     */
    self.initDB = function () {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = function (event) {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
          store.createIndex("timestamp", "timestamp", { unique: false });
          store.createIndex("portalGuid", "portalGuid", { unique: false });
          store.createIndex("lat", "lat", { unique: false });
          store.createIndex("lng", "lng", { unique: false });
        }
      };

      request.onsuccess = function (event) {
        db = event.target.result;
        self.refreshLayer();
      };

      request.onerror = function (e) {
        console.error("[BattleBeacon] DB Open Error:", e);
      };
    };

    /**
     * COMMデータ受信時のフック
     */
    self.onPublicChatDataAvailable = function (data) {
      if (!self.options.autoRecord) return;
      if (worker && data.result && data.result.length > 0) {
        worker.postMessage({ cmd: "processComm", data: data.result });
      }
    };

    /**
     * ポータル詳細フック
     */
    self.onPortalDetailsUpdated = function (data) {
      if (!data || !data.guid) return;
      const guid = data.guid;
      const pData = data.portalData || {};
      const title = pData.title || "Unknown Portal";

      let lat = null, lng = null;
      if (pData.latE6) lat = pData.latE6 / 1e6;
      if (pData.lngE6) lng = pData.lngE6 / 1e6;

      let $details = $(".linkdetails");
      if ($details.length === 0) {
          const $container = $('#portaldetails');
          if ($container.length > 0) {
             $details = $('<div class="linkdetails"></div>').appendTo($container);
          }
      }

      if ($details.find('.bb-log-link').length > 0) return;

      const $link = $('<aside><a href="#" class="bb-log-link" title="View Battle Beacon History">Battle Beacon Logs</a></aside>');
      $link.on('click', function(e) {
          e.preventDefault();
          self.showDialog({
              portalGuid: guid,
              portalName: title,
              lat: lat,
              lng: lng
          });
      });

      if ($details.length > 0) {
          $details.append($link);
      }
    };

    /**
     * DBから条件に合うデータを取得する
     */
    self.fetchRecords = function (filters = {}) {
      return new Promise((resolve, reject) => {
        if (!db) return resolve([]);
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          return resolve([]);
        }

        const tx = db.transaction([STORE_NAME], "readonly");
        const store = tx.objectStore(STORE_NAME);
        const index = store.index("timestamp");
        const request = index.openCursor(null, "prev");
        const results = [];

        const EPSILON = 0.000005; // 座標誤差許容範囲

        request.onsuccess = function (event) {
          const cursor = event.target.result;
          if (cursor) {
            const rec = cursor.value;
            let match = true;

            // 1. ポータルフィルタ
            if (filters.portalGuid) {
                if (rec.portalGuid) {
                    if (rec.portalGuid !== filters.portalGuid) {
                        match = false;
                    }
                } else {
                    if (filters.lat != null && filters.lng != null && rec.lat != null && rec.lng != null) {
                         const latDiff = Math.abs(rec.lat - filters.lat);
                         const lngDiff = Math.abs(rec.lng - filters.lng);
                         if (latDiff > EPSILON || lngDiff > EPSILON) {
                             match = false;
                         }
                    } else {
                        match = false;
                    }
                }
            }

            // 2. その他のフィルタ
            if (match && filters.category && rec.category !== filters.category)
              match = false;
            if (match && filters.startDate && rec.timestamp < filters.startDate)
              match = false;
            if (match && filters.endDate && rec.timestamp > filters.endDate)
              match = false;
            if (match && filters.bounds) {
              if (!filters.bounds.contains([rec.lat, rec.lng])) match = false;
            }

            if (match) results.push(rec);
            cursor.continue();
          } else {
            resolve(results);
          }
        };
        request.onerror = (e) => reject(e);
      });
    };

    /**
     * データを削除する
     */
    self.deleteRecords = function (criteria) {
      return new Promise((resolve, reject) => {
        if (!db || !db.objectStoreNames.contains(STORE_NAME)) {
          return reject("DB not ready");
        }
        const tx = db.transaction([STORE_NAME], "readwrite");
        const store = tx.objectStore(STORE_NAME);

        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e);

        if (criteria.all) {
          store.clear();
        } else if (criteria.olderThan) {
          const index = store.index("timestamp");
          const range = IDBKeyRange.upperBound(criteria.olderThan);
          index.openCursor(range).onsuccess = function (e) {
            const cursor = e.target.result;
            if (cursor) {
              cursor.delete();
              cursor.continue();
            }
          };
        } else if (criteria.ids && criteria.ids.length > 0) {
          criteria.ids.forEach((id) => store.delete(id));
        }
      });
    };

    /**
     * レコードの配列をポータル＆時間（セッション）でまとめる
     */
    self.mergeRecordsToSessions = function(records) {
        // ポータルごとにグループ化
        const portalGroups = {};
        records.forEach(r => {
            const key = r.portalGuid || `LOC_${r.lat.toFixed(6)}_${r.lng.toFixed(6)}`;
            if (!portalGroups[key]) portalGroups[key] = [];
            portalGroups[key].push(r);
        });

        const sessions = [];
        const SESSION_TIMEOUT = 45 * 60 * 1000; // 45分

        Object.keys(portalGroups).forEach(key => {
            // 昇順ソート（時間を前方から追うため）
            const group = portalGroups[key].sort((a, b) => a.timestamp - b.timestamp);
            let currentSession = null;

            group.forEach(r => {
                if (!currentSession) {
                    currentSession = {
                        id: r.id, // 最初のイベントIDを基準にする
                        timestamp: r.timestamp, // セッションの開始時間
                        portalName: r.portalName,
                        portalGuid: r.portalGuid,
                        lat: r.lat,
                        lng: r.lng,
                        category: r.category || "",
                        rarity: r.rarity || "",
                        deployer: "",
                        deployerFaction: "",
                        winner: "",
                        records: [r.id]
                    };
                    if (r.type === "deploy") {
                        currentSession.deployer = r.deployer || "Unknown";
                        currentSession.deployerFaction = r.deployerFaction || "Unknown";
                        currentSession.rarity = r.rarity;
                    } else if (r.type === "result") {
                        currentSession.winner = r.faction || "";
                        currentSession.category = r.category;
                    }
                } else {
                    // セッション継続判定
                    if (r.timestamp - currentSession.timestamp <= SESSION_TIMEOUT) {
                        currentSession.records.push(r.id);
                        if (r.type === "deploy" && !currentSession.deployer) {
                            currentSession.deployer = r.deployer || "Unknown";
                            currentSession.deployerFaction = r.deployerFaction || "Unknown";
                            currentSession.rarity = r.rarity;
                        } else if (r.type === "result") {
                            // ログが一種類しか来ない前提だが、複数来た場合は最新の結果で上書き
                            currentSession.winner = r.faction || "";
                            currentSession.category = r.category;
                        }
                    } else {
                        // タイムアウトした場合は別セッション
                        sessions.push(currentSession);
                        currentSession = {
                            id: r.id,
                            timestamp: r.timestamp,
                            portalName: r.portalName,
                            portalGuid: r.portalGuid,
                            lat: r.lat,
                            lng: r.lng,
                            category: r.category || "",
                            rarity: r.rarity || "",
                            deployer: r.type === "deploy" ? (r.deployer || "Unknown") : "",
                            deployerFaction: r.type === "deploy" ? (r.deployerFaction || "Unknown") : "",
                            winner: r.type === "result" ? (r.faction || "") : "",
                            records: [r.id]
                        };
                    }
                }
            });
            if (currentSession) {
                sessions.push(currentSession);
            }
        });

        // 全セッションを降順（最新順）に戻す
        return sessions.sort((a, b) => b.timestamp - a.timestamp);
    };

    /**
     * CSV変換ユーティリティ
     */
    self.toCSV = function(records) {
        const headers = ["id", "timestamp", "faction", "category", "rarity", "portalName", "portalGuid", "lat", "lng"];
        const headerRow = headers.join(",");
        const rows = records.map(r => {
            return headers.map(h => {
                let val = r[h];
                if (val === undefined || val === null) val = "";
                if (typeof val === 'string') {
                    val = `"${val.replace(/"/g, '""')}"`;
                }
                return val;
            }).join(",");
        });
        return headerRow + "\n" + rows.join("\n");
    };

    /**
     * CSVパースユーティリティ
     */
    self.parseCSV = function(text) {
        const lines = text.trim().split(/\r?\n/);
        if (lines.length < 2) return [];

        const headers = lines[0].split(",").map(h => h.replace(/^"|"$/g, '').trim());

        const result = [];
        for(let i=1; i<lines.length; i++) {
            const row = lines[i].split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/);

            if (row.length !== headers.length) continue;

            const obj = {};
            row.forEach((val, idx) => {
                let v = val.trim();
                if (v.startsWith('"') && v.endsWith('"')) {
                    v = v.slice(1, -1).replace(/""/g, '"');
                }
                const key = headers[idx];
                if (key === "timestamp" || key === "lat" || key === "lng") {
                    v = Number(v);
                }
                obj[key] = v;
            });

            if (obj.id && obj.timestamp) {
                result.push(obj);
            }
        }
        return result;
    };

    /**
     * マップレイヤーの更新
     */
    self.refreshLayer = async function () {
      if (!self.layerGroup) return;
      self.layerGroup.clearLayers();

      if (self.progressLayerGroup) {
          self.progressLayerGroup.clearLayers();
      }

      // 既存のタイマーをすべてクリア
      if (self.activeTimers) {
          self.activeTimers.forEach(t => clearInterval(t));
          self.activeTimers = [];
      }

      const records = await self.fetchRecords({});
      const sessions = self.mergeRecordsToSessions(records);
      const stats = {};

      sessions.forEach((session) => {
        let key;
        if (session.portalGuid) {
            key = session.portalGuid;
        } else {
            key = `LOC_${session.lat.toFixed(6)}_${session.lng.toFixed(6)}`;
        }

        if (!stats[key]) {
          stats[key] = {
            lat: session.lat,
            lng: session.lng,
            count: 0,
            lastWon: session.winner, // 最新セッションの勝者
            niaDeployed: session.deployer === "NIASection14", // 最新セッションがNIAデプロイか
            guid: session.portalGuid,
            latestSession: session // 最新セッションを保持して進行状況に利用
          };
        }
        stats[key].count++;
        // 過去のセッション（ループの2周目以降）で上書きしないように更新は行わない
      });

      Object.keys(stats).forEach((key) => {
        const s = stats[key];

        // --- マーカー非表示判定 ---
        let shouldHide = false;
        if (s.latestSession) {
             const now = Date.now();
             const ls = s.latestSession;

             // 勝敗決定マーカー非表示判定
             if (self.options.hideFinishedMarkers && ls.winner !== "") {
                 shouldHide = true;
             }

             // 時間超過マーカー非表示判定
             if (!shouldHide && self.options.hideOldMarkers) {
                 const elapsedMins = (now - ls.timestamp) / (60 * 1000);
                 if (elapsedMins > self.options.hideOldMarkersMinutes) {
                     shouldHide = true;
                 }
             }
        }
        
        if (shouldHide) return; // 判定を満たす場合はマーカーおよびProgressの描画をスキップして次へ

        let factionClass = "bb-neu";
        if (s.lastWon === "Enlightened") factionClass = "bb-enl";
        else if (s.lastWon === "Resistance") factionClass = "bb-res";
        // NIASection14 デプロイ歴があり、かつ勝者がいない（デプロイのみ）の場合は強制的に bb-nia ベースにする
        else if (s.niaDeployed && !s.lastWon) factionClass = "bb-nia";

        let markerClass = "battle-beacon-marker";
        if (s.niaDeployed) {
            markerClass += " bb-nia-deploy";
        }

        const icon = L.divIcon({
          className: markerClass,
          html: `<div class="bb-icon ${factionClass}"><div class="bb-count">${s.count}</div></div>`,
          iconSize: [30, 30],
        });

        const marker = L.marker([s.lat, s.lng], {
          icon: icon,
          title: `Battle Beacon History: ${s.count} times`,
          opacity: self.options.markerOpacity,
          interactive: false
        });

        self.layerGroup.addLayer(marker);

        // --- 進行状況・カウントダウンレイヤーの描画 ---
        if (self.progressLayerGroup && s.latestSession) {
            const ls = s.latestSession;
            const now = Date.now();
            const ACTIVE_THRESHOLD = 45 * 60 * 1000; // 45分以内のセッションを「アクティブ」とみなす

            // デプロイ（または最初のイベント）の時刻を基準にする
            const startTime = ls.timestamp;
            const elapsed = now - startTime;

            if (elapsed >= 0 && elapsed < ACTIVE_THRESHOLD) {
                const isVeryRare = ls.rarity === "Very Rare";

                // フェーズ時間定義
                const pendingDuration = isVeryRare ? 0 : 10 * 60 * 1000;
                const phaseDuration = 3 * 60 * 1000;
                const displayCheckpoints = isVeryRare ? 5 : 3;

                // 終了判定: resultを受信済み（winnerが存在する）か、最大時間を過ぎているか
                const maxEndTime = startTime + pendingDuration + (displayCheckpoints * phaseDuration);
                let isFinished = (ls.winner !== "") || (now >= maxEndTime);

                // バトルフェイズが終了している場合はProgress表示させない
                if (!isFinished) {
                    let currentPhase = 0;
                    let nextTargetTime = 0;

                    if (elapsed < pendingDuration) {
                        // Pending中（Rareの最初の10分間）
                        currentPhase = 0;
                        nextTargetTime = startTime + pendingDuration;
                    } else {
                        // バトル中
                        const battleElapsed = elapsed - pendingDuration;
                        currentPhase = Math.floor(battleElapsed / phaseDuration) + 1; // 1〜
                        if (currentPhase > displayCheckpoints) {
                            currentPhase = displayCheckpoints;
                        }
                        nextTargetTime = startTime + pendingDuration + (currentPhase * phaseDuration);
                    }

                    // チェックポイントの描画用HTML生成
                    let checkpointsHtml = '<div class="bb-checkpoints-row">';
                    for (let i = 1; i <= displayCheckpoints; i++) {
                        let facClass = "";
                        if (i <= currentPhase) {
                            facClass = "active"; // 現在到達している（または進行中の）フェーズ
                        }
                        checkpointsHtml += `<div class="bb-progress-item ${facClass}"></div>`;
                    }
                    checkpointsHtml += '</div>';

                    const timerClass = isVeryRare ? "vrare" : "rare";
                    const countdownHtml = `<div class="bb-countdown ${timerClass}">--:--</div>`;

                    const progressIcon = L.divIcon({
                        className: "bb-progress-container",
                        html: checkpointsHtml + countdownHtml,
                        iconSize: [60, 30],
                        iconAnchor: [30, 0] // マーカー本体の下にオフセットする
                    });

                    const progressMarker = L.marker([s.lat, s.lng], {
                        icon: progressIcon,
                        interactive: false
                    });

                    self.progressLayerGroup.addLayer(progressMarker);

                    // タイマーの開始
                    const timerId = setInterval(() => {
                        if (!self.progressLayerGroup || !self.progressLayerGroup.hasLayer(progressMarker)) {
                            clearInterval(timerId);
                            return;
                        }

                        const remainMs = nextTargetTime - Date.now();
                        const el = progressMarker.getElement();
                        if (!el) return;
                        const timerEl = el.querySelector('.bb-countdown');
                        if (!timerEl) return;

                        if (remainMs <= 0) {
                            timerEl.textContent = "00:00";
                            clearInterval(timerId);
                            // 0秒になったら自動的に全体のレイヤーを再描画して次のフェーズへ移行させる
                            self.refreshLayer();
                        } else {
                            const totalSec = Math.floor(remainMs / 1000);
                            const m = Math.floor(totalSec / 60);
                            const s = totalSec % 60;
                            timerEl.textContent = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
                        }
                    }, 1000);
                    self.activeTimers.push(timerId);
                }
            }
        }
      });
    };

    /**
     * ダイアログ表示
     */
    self.showDialog = async function (initialFilter = {}) {
      const dialogId = "battle-beacon-dialog";
      const $existing = $('#' + dialogId);
      if ($existing.length > 0) {
          if ($existing.hasClass('ui-dialog-content')) {
              $existing.dialog('destroy');
          }
          $existing.remove();
      }

      let filterHeader = "";
      if (initialFilter.portalGuid) {
          const pName = initialFilter.portalName || "Target Portal";
          let pInfo = "";
          if (initialFilter.portalGuid.startsWith("http") || initialFilter.portalGuid.length < 10) {
              pInfo = "(Coordinate Match)";
          } else {
              pInfo = "(" + initialFilter.portalGuid.substring(0, 8) + "...)";
          }

          filterHeader = `
            <div class="bb-active-filter" style="padding: 8px; background: #222; border: 1px solid #555; margin-bottom: 10px; color: #eee; display:flex; justify-content:space-between; align-items:center;">
                <span>Filtering by: <strong>${pName}</strong> <small style="color:#999">${pInfo}</small></span>
                <button id="bb-btn-clear-portal" style="padding: 2px 8px; cursor:pointer;">Clear Filter</button>
            </div>
          `;
      }

      const html = `
        <div id="${dialogId}">
            ${filterHeader}
            <fieldset style="margin-bottom: 8px; padding: 5px; border: 1px solid #444;">
               <legend>Map Marker Settings</legend>
               <label><input type="checkbox" id="bb-opt-hide-old" ${self.options.hideOldMarkers ? 'checked' : ''}> Hide older than</label>
               <input type="number" id="bb-opt-hide-old-min" value="${self.options.hideOldMarkersMinutes}" style="width: 60px;" min="0"> mins
               <label style="margin-left: 10px;"><input type="checkbox" id="bb-opt-hide-fin" ${self.options.hideFinishedMarkers ? 'checked' : ''}> Hide finished (has winner)</label>
            </fieldset>
            <div class="filters">
                <label>From: <input type="date" id="bb-filter-from"></label>
                <label>To: <input type="date" id="bb-filter-to"></label>
                <label>Cat:
                    <select id="bb-filter-cat">
                        <option value="">All</option>
                        <option value="CAT-I">I</option>
                        <option value="CAT-II">II</option>
                        <option value="CAT-III">III</option>
                        <option value="CAT-IV">IV</option>
                        <option value="CAT-V">V</option>
                        <option value="CAT-VI">VI</option>
                    </select>
                </label>
                <label><input type="checkbox" id="bb-filter-view"> Current View</label>
                <button id="bb-btn-search">Filter</button>
                <button id="bb-btn-reset">Reset</button>
            </div>
            <div class="actions" style="margin-top:5px; border-top:1px solid #444; padding-top:5px; display:flex; flex-wrap:wrap; justify-content:space-between; gap:5px;">
                 <div>
                     <button id="bb-btn-export">Export (CSV)</button>
                     <button id="bb-btn-import">Import (CSV)</button>
                 </div>
                 <div>
                    <label style="font-size: 0.9em;">Delete Older Than: <input type="date" id="bb-delete-date" style="width:110px;"></label>
                    <button id="bb-btn-delete-older" style="color:red;">Del</button>
                    <button id="bb-btn-delete-all" style="color:red; margin-left:5px;">Del All</button>
                 </div>
            </div>
            <hr>
            <div class="results-table-wrapper" style="max-height:300px; overflow-y:auto; overflow-x:auto; -webkit-overflow-scrolling:touch;">
                <table id="bb-results-table" class="zebra">
                    <thead>
                        <tr>
                            <th>Time</th>
                            <th>Portal</th>
                            <th>Deployer</th>
                            <th>Cat/Rarity</th>
                            <th>Winner</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody></tbody>
                </table>
            </div>
            <div id="bb-status-bar">Loading...</div>
        </div>
      `;

      dialog({
        html: html,
        id: dialogId,
        title: "Battle Beacon Logs",
        width: window.isSmartphone() ? 'auto' : 650,
        height: "auto",
        closeCallback: () => {},
      }).dialog("option", "position", {
        my: "center",
        at: "center",
        of: window,
      });

      $("#bb-btn-search").click(() => updateTable());
      
      // Marker設定のイベントハンドラ
      $("#bb-opt-hide-old").change(function() {
        self.options.hideOldMarkers = $(this).is(":checked");
        self.saveOptions();
      });
      $("#bb-opt-hide-old-min").change(function() {
        self.options.hideOldMarkersMinutes = parseInt($(this).val()) || 1440;
        self.saveOptions();
      });
      $("#bb-opt-hide-fin").change(function() {
        self.options.hideFinishedMarkers = $(this).is(":checked");
        self.saveOptions();
      });

      $("#bb-btn-reset").click(() => {
        $("#bb-filter-from").val("");
        $("#bb-filter-to").val("");
        $("#bb-filter-cat").val("");
        $("#bb-filter-view").prop("checked", false);
        initialFilter.portalGuid = null;
        initialFilter.lat = null;
        initialFilter.lng = null;
        $(".bb-active-filter").remove();
        updateTable({});
      });

      $("#bb-btn-clear-portal").click(() => {
        initialFilter.portalGuid = null;
        initialFilter.lat = null;
        initialFilter.lng = null;
        $(".bb-active-filter").remove();
        updateTable();
      });

      $("#bb-btn-export").click(self.exportData);
      $("#bb-btn-import").click(self.triggerImport);

      $("#bb-results-table").on("click", ".bb-portal-link", function (e) {
        e.preventDefault();
        const lat = $(this).data("lat");
        const lng = $(this).data("lng");
        if (typeof window.selectPortalByLatLng === 'function') {
            window.selectPortalByLatLng(lat, lng);
        } else {
            window.map.setView([lat, lng], 17);
        }
      });

      $("#bb-results-table").on("click", ".bb-del-btn", function () {
        const idsStr = $(this).data("ids");
        if (!idsStr) return;
        const ids = idsStr.split(",");
        const row = $(this).closest("tr");
        if (confirm("Delete this session (all associated records)?")) {
          self.deleteRecords({ ids: ids }).then(() => {
            row.remove();
            self.refreshLayer();
          });
        }
      });

      $("#bb-btn-delete-all").click(() => {
        if (confirm("Warning: This will delete ALL records.\nAre you sure?")) {
          self.deleteRecords({ all: true }).then(() => {
            self.refreshLayer();
            updateTable();
            alert("All records deleted.");
          });
        }
      });

      $("#bb-btn-delete-older").click(() => {
        const dateStr = $("#bb-delete-date").val();
        if (!dateStr) {
            alert("Please select a date to delete records older than that date.");
            return;
        }
        const deleteTimestamp = new Date(dateStr).getTime();

        if (confirm(`Delete all records older than ${dateStr}?`)) {
          self.deleteRecords({ olderThan: deleteTimestamp }).then(() => {
            self.refreshLayer();
            updateTable();
            alert("Old records deleted.");
          });
        }
      });

      async function updateTable(overrideFilter = null) {
        $("#bb-status-bar").text("Querying...");
        const filters = overrideFilter || {};

        if (!overrideFilter) {
          const from = $("#bb-filter-from").val();
          if (from) filters.startDate = new Date(from).getTime();
          const to = $("#bb-filter-to").val();
          if (to)
            filters.endDate = new Date(to).getTime() + 24 * 60 * 60 * 1000;
          filters.category = $("#bb-filter-cat").val() || null;
          if ($("#bb-filter-view").is(":checked")) {
            filters.bounds = window.map.getBounds();
          }
          if (initialFilter.portalGuid) {
            filters.portalGuid = initialFilter.portalGuid;
            filters.lat = initialFilter.lat;
            filters.lng = initialFilter.lng;
          }
        }

        const records = await self.fetchRecords(filters);
        const sessions = self.mergeRecordsToSessions(records);
        const tbody = $("#bb-results-table tbody");
        tbody.empty();

        const MAX_DISPLAY = 200;
        const displaySessions = sessions.slice(0, MAX_DISPLAY);

        if (displaySessions.length === 0) {
             tbody.append('<tr><td colspan="6" style="text-align:center; padding:10px;">No records found.</td></tr>');
        } else {
            displaySessions.forEach((s) => {
              const dateStr = new Date(s.timestamp).toLocaleString();

              let winnerClass = "neu";
              if (s.winner === "Enlightened") winnerClass = "enl";
              else if (s.winner === "Resistance") winnerClass = "res";

              let deployerClass = "neu";
              if (s.deployer === "NIASection14") deployerClass = "nia";
              else if (s.deployerFaction === "ENLIGHTENED") deployerClass = "enl";
              else if (s.deployerFaction === "RESISTANCE") deployerClass = "res";

              const IdsAttr = s.records.join(",");

              const row = $(`
                <tr>
                    <td><small>${dateStr}</small></td>
                    <td><a href="#" class="bb-portal-link" data-guid="${s.portalGuid}" data-lat="${s.lat}" data-lng="${s.lng}">${s.portalName}</a></td>
                    <td class="${deployerClass}">${s.deployer || '-'}</td>
                    <td><small>${s.category}<br>${s.rarity}</small></td>
                    <td class="${winnerClass}">${s.winner || '-'}</td>
                    <td><button class="bb-del-btn" data-ids="${IdsAttr}">×</button></td>
                </tr>
              `);
              tbody.append(row);
            });
        }

        $("#bb-status-bar").text(
          `Found ${sessions.length} sessions. (Showing top ${displaySessions.length})`,
        );
      }

      updateTable();
    };

    self.exportData = async function () {
      const records = await self.fetchRecords();
      const csv = self.toCSV(records);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `battle_beacon_export_${new Date().getTime()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    };

    self.triggerImport = function () {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".csv";
      input.onchange = function (e) {
        if (e.target.files && e.target.files[0]) {
          self.importData(e.target.files[0]);
        }
      };
      input.click();
    };

    self.importData = function (file) {
      const reader = new FileReader();
      reader.onload = function (e) {
        try {
          const data = self.parseCSV(e.target.result);
          if (data.length === 0) throw new Error("No valid records found in CSV");
          self.showImportConfirmDialog(data);
        } catch (err) {
          alert("Import failed: " + err);
        }
      };
      reader.readAsText(file);
    };

    self.showImportConfirmDialog = function(records) {
        const html = `
            <div style="text-align:center;">
                <p><strong>${records.length}</strong> records found in CSV file.</p>
                <p>How would you like to import?</p>
                <hr>
                <p style="margin-bottom:15px;">
                    <strong>Merge:</strong> Add new records and update existing ones.<br>
                    <small>(Existing non-overlapping data will be kept)</small>
                </p>
                <p style="margin-bottom:15px;">
                    <strong>Replace:</strong> <span style="color:red;">Delete ALL existing records</span> and import these.<br>
                    <small>(Current database will be cleared)</small>
                </p>
            </div>
        `;

        dialog({
            html: html,
            id: 'bb-import-confirm',
            title: 'Import Options',
            width: 400,
            buttons: {
                'Merge': function() {
                    self.executeImport(records, false);
                    $(this).dialog('close');
                },
                'REPLACE (Delete All)': function() {
                    if (confirm("Warning: This will delete ALL your current Battle Beacon logs.\nAre you sure?")) {
                        self.executeImport(records, true);
                        $(this).dialog('close');
                    }
                },
                'Cancel': function() {
                    $(this).dialog('close');
                }
            }
        });
    };

    self.executeImport = function(records, isReplace) {
        const tx = db.transaction([STORE_NAME], "readwrite");
        const store = tx.objectStore(STORE_NAME);

        if (isReplace) {
            store.clear();
        }

        let count = 0;
        records.forEach((rec) => {
            if (rec.id && rec.timestamp) {
                store.put(rec);
                count++;
            }
        });

        tx.oncomplete = () => {
            const msg = isReplace
                ? `Replaced database with ${count} records.`
                : `Merged ${count} records into database.`;
            alert(msg);
            self.refreshLayer();
            if ($('#battle-beacon-dialog').length > 0) {
            }
        };
        tx.onerror = (e) => {
            alert("Import transaction failed: " + e.target.error);
        };
    };

    self.addCss = function () {
      const css = `
        .battle-beacon-marker {
            display: flex;
            justify-content: center;
            align-items: center;
            pointer-events: none;
        }
        .bb-icon {
            width: 20px;
            height: 20px;
            border: 2px solid #888;
            transform: rotate(45deg);
            display: flex;
            justify-content: center;
            align-items: center;
            box-shadow: 0 0 4px #000;
        }
        .bb-count {
            transform: rotate(-45deg);
            font-size: 11px;
            font-weight: bold;
            color: #fff;
            text-shadow: 0 0 3px #000, 0 0 1px #000;
        }
        .bb-icon.bb-enl {
            background: rgba(0, 200, 0, 0.5);
            border-color: #00ff00;
            box-shadow: 0 0 8px #00ff00;
        }
        .bb-icon.bb-res {
            background: rgba(0, 100, 220, 0.5);
            border-color: #0088ff;
            box-shadow: 0 0 8px #0088ff;
        }
        .bb-icon.bb-nia {
            background: rgba(255, 215, 0, 0.5); /* Gold for NIA */
            border-color: #ffd700;
            box-shadow: 0 0 8px #ffd700;
        }

        .battle-beacon-marker.bb-nia-deploy .bb-icon {
            border: 3px solid #ffd700; /* Thicker gold border */
            box-shadow: 0 0 4px #000, 0 0 10px #ffd700, inset 0 0 5px #ffd700;
        }

        /* Background base for NIA Logo visibility against raw map backgrounds */
        .battle-beacon-marker.bb-nia-deploy::before {
            content: "";
            position: absolute;
            top: -16px;
            right: -16px;
            width: 22px;
            height: 22px;
            background-color: rgba(0, 0, 0, 0.85);
            border-radius: 50%;
            z-index: 9;
            box-shadow: 0 0 4px #000;
        }

        /* Add Niantic Logo pseudo-element for NIA Deploys */
        .battle-beacon-marker.bb-nia-deploy::after {
            content: "";
            position: absolute;
            top: -14px;
            right: -14px;
            width: 18px;
            height: 18px;
            background-color: #ffd700;
            -webkit-mask-image: url("data:image/svg+xml,%3C%3Fxml%20version%3D%221.0%22%20encoding%3D%22UTF-8%22%3F%3E%3Csvg%20version%3D%221.1%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22800%22%20height%3D%22800%22%3E%3Cpath%20d%3D%22M0%200%20C0.90443848%200.48339844%200.90443848%200.48339844%201.82714844%200.9765625%20C14.85118148%207.96818744%2026.63679106%2016.57389821%2038%2026%20C38.93972656%2026.75410156%2039.87945312%2027.50820312%2040.84765625%2028.28515625%20C49.37711471%2035.25835797%2057.15558953%2042.96724258%2064.9375%2050.75%20C65.48165558%2051.29324921%2066.02581116%2051.83649841%2066.5864563%2052.39620972%20C72.60614304%2058.41703124%2078.49973411%2064.49438872%2084%2071%20C84.87690064%2072.00972599%2085.75446461%2073.01887645%2086.6328125%2074.02734375%20C94.10855675%2082.75685702%20101.11296321%2091.80105352%20108%20101%20C108.598125%20101.79841309%20109.19625%20102.59682617%20109.8125%20103.41943359%20C116.80704473%20112.77945333%20123.65690583%20122.18210325%20130%20132%20C130.7986758%20133.210166%20131.59821063%20134.41976534%20132.3984375%20135.62890625%20C181.91686895%20210.82356142%20219.60304937%20294.77375694%20269%20513%20C269.08677002%20514.04099854%20269.08677002%20514.04099854%20269.17529297%20515.10302734%20C273.40743651%20568.21203338%20270.04786871%20630.71050048%20234.31640625%20673.46826172%20C218.5644233%20691.7968858%20197.92029191%20703.4537259%20174%20707%20C126.79038057%20709.93995654%2089.22760593%20689.95638613%2054%20660%20C46.22008093%20653.06706864%2038.70211316%20645.88860048%2031.33520508%20638.52050781%20C29.80762584%20636.99513287%2028.27216418%20635.47799328%2026.73632812%20633.9609375%20C21.11818616%20628.37430092%2015.89958633%20622.64500172%2010.95043945%20616.44287109%20C8.88416272%20613.85491703%206.73650668%20611.35865975%204.55297852%20608.87011719%20C-2.42410706%20600.91127471%20-8.76403025%20592.54551611%20-15%20584%20C-15.54865723%20583.25105469%20-16.09731445%20582.50210938%20-16.66259766%20581.73046875%20C-36%20555.30324074%20-36%20555.30324074%20-36%20552%20C-36.83917969%20552.18792114%20-36.83917969%20552.18792114%20-37.6953125%20552.37963867%20C-55.03320614%20556.22108315%20-72.46317606%20559.29004288%20-90.0491333%20561.72857666%20C-91.88355733%20561.98379938%20-93.71696559%20562.24629282%20-95.55029297%20562.50927734%20C-114.1242319%20565.07239061%20-132.65345151%20565.30892503%20-151.375%20565.375%20C-152.55562012%20565.38294586%20-153.73624023%20565.39089172%20-154.95263672%20565.39907837%20C-176.04067191%20565.5081026%20-197.01635657%20564.23938178%20-217.5625%20559.1875%20C-218.64128418%20558.92888184%20-219.72006836%20558.67026367%20-220.83154297%20558.40380859%20C-244.50347183%20552.54701936%20-266.26920094%20541.94678414%20-284%20525%20C-284.67546875%20524.39929688%20-285.3509375%20523.79859375%20-286.046875%20523.1796875%20C-302.16089079%20508.29033691%20-312.13398375%20484.83082631%20-313%20463%20C-313.0515625%20461.94167969%20-313.103125%20460.88335938%20-313.15625%20459.79296875%20C-314.20638828%20418.70630857%20-292.58949175%20379.51339505%20-265.5625%20349.8125%20C-264.84191406%20349.05582031%20-264.12132812%20348.29914063%20-263.37890625%20347.51953125%20C-261.47664507%20345.50482113%20-259.66944%20343.46125165%20-257.8671875%20341.359375%20C-253.33344888%20336.15315923%20-248.452504%20331.3066511%20-243.5625%20326.4375%20C-242.20801758%20325.0772168%20-242.20801758%20325.0772168%20-240.82617188%20323.68945312%20C-235.71288041%20318.58356687%20-230.50689901%20313.6774966%20-225%20309%20C-223.99047314%20308.12287011%20-222.98133049%20307.24529774%20-221.97265625%20306.3671875%20C-213.24314249%20298.89144283%20-204.19900247%20291.88698521%20-195%20285%20C-194.22285645%20284.41782715%20-193.44571289%20283.8356543%20-192.64501953%20283.23583984%20C-181.93442056%20275.23296428%20-171.07736964%20267.48677396%20-160%20260%20C-160.18792114%20259.0402124%20-160.18792114%20259.0402124%20-160.37963867%20258.06103516%20C-174.74526916%20184.08943946%20-188.36754362%2092.99252928%20-145%2026%20C-142.20558897%2022.1255727%20-139.20763028%2018.53805179%20-136%2015%20C-135.55672363%2014.50757812%20-135.11344727%2014.01515625%20-134.65673828%2013.5078125%20C-99.0488211%20-25.55802633%20-43.69866288%20-23.76554162%200%200%20Z%20M-97%2041%20C-97.66773438%2041.56203125%20-98.33546875%2042.1240625%20-99.0234375%2042.703125%20C-112.77090035%2055.2008185%20-118.81230196%2073.78700551%20-122.75%2091.375%20C-122.94883789%2092.25865234%20-123.14767578%2093.14230469%20-123.35253906%2094.05273438%20C-126.80102984%20110.53214312%20-127.37435587%20126.97248488%20-127.3125%20143.75%20C-127.31067719%20144.78013214%20-127.30885437%20145.81026428%20-127.30697632%20146.87161255%20C-127.21907393%20176.50044259%20-123.981402%20205.96147608%20-118%20235%20C-109.73371441%20230.91816518%20-101.51551783%20226.76515603%20-93.375%20222.4375%20C-49.7037996%20199.36463977%20-4.67667545%20180.13321333%2042%20164%20C42.95680664%20163.66822754%2043.91361328%20163.33645508%2044.89941406%20162.99462891%20C47.45116875%20162.11350318%2050.00562334%20161.24113638%2052.5625%20160.375%20C53.28880615%20160.12693604%2054.0151123%20159.87887207%2054.76342773%20159.62329102%20C57.64137939%20158.6656211%2059.94376139%20158%2063%20158%20C64.45117188%20159.64208984%2064.45117188%20159.64208984%2065.96875%20161.9609375%20C66.53513184%20162.81727783%2067.10151367%20163.67361816%2067.68505859%20164.5559082%20C68.58345459%20165.95135864%2068.58345459%20165.95135864%2069.5%20167.375%20C70.11568848%20168.31496826%2070.73137695%20169.25493652%2071.36572266%20170.22338867%20C77.10173717%20179.03168657%2082.60370059%20187.98047098%2088%20197%20C87.46665039%20197.08709229%2086.93330078%20197.17418457%2086.38378906%20197.26391602%20C77.96272739%20198.78404787%2069.88954493%20201.35326033%2061.75%20203.9375%20C60.60300125%20204.30006393%2060.60300125%20204.30006393%2059.43283081%20204.66995239%20C25.60206981%20215.39126151%20-6.86313218%20228.97426743%20-39%20244%20C-39.96244629%20244.44698242%20-40.92489258%20244.89396484%20-41.91650391%20245.35449219%20C-55.31910524%20251.59003506%20-68.35994065%20258.30901121%20-81.27490234%20265.49707031%20C-83.97944199%20266.98866197%20-86.69881389%20268.4483094%20-89.42578125%20269.8984375%20C-119.4307379%20285.90197806%20-148.3598082%20304.83225844%20-175%20326%20C-175.95737061%20326.76014404%20-175.95737061%20326.76014404%20-176.93408203%20327.53564453%20C-184.62596704%20333.66520176%20-192.17375411%20339.8821461%20-199.375%20346.5859375%20C-201.48259294%20348.52417029%20-203.6179584%20350.40346901%20-205.78515625%20352.2734375%20C-216.78467369%20361.86996843%20-227.12512405%20372.4099085%20-236%20384%20C-237.03512725%20385.29663667%20-238.0717018%20386.59211866%20-239.109375%20387.88671875%20C-256.42681354%20409.71091876%20-270.7994235%20435.27289704%20-268%20464%20C-265.44165395%20478.23841405%20-257.43090461%20489.78327236%20-245.90625%20498.28125%20C-198.24048118%20531.19153352%20-126.07640797%20522.51684312%20-72.22851562%20512.78613281%20C-35.73742442%20506.06002974%20-0.25157799%20496.52328367%2035%20485%20C35.63959656%20484.79159485%2036.27919312%20484.5831897%2036.93817139%20484.36846924%20C87.5309297%20467.85980962%20137.70105954%20446.25083466%20184%20420%20C184.92780487%20424.39541079%20185.85392034%20428.79116657%20186.77734375%20433.1875%20C187.63969196%20437.29270334%20188.50820325%20441.39656112%20189.37890625%20445.5%20C189.83605353%20447.66664219%20190.29308647%20449.8333085%20190.75%20452%20C190.97260498%20453.04414063%20191.19520996%20454.08828125%20191.42456055%20455.1640625%20C191.62992432%20456.14117187%20191.83528809%20457.11828125%20192.046875%20458.125%20C192.32289551%20459.42824219%20192.32289551%20459.42824219%20192.60449219%20460.7578125%20C193%20463%20193%20463%20193%20466%20C139.64132236%20494.35175525%2084.21775868%20516.52724498%2026.68211365%20534.85743713%20C21.43997769%20536.52844268%2016.21566989%20538.2481344%2011%20540%20C14.05819299%20545.6240915%2017.56210342%20550.73728342%2021.375%20555.875%20C21.98714355%20556.70217529%2022.59928711%20557.52935059%2023.22998047%20558.3815918%20C29.03706645%20566.16172169%2035.13485303%20573.67271468%2041.39746094%20581.08886719%20C42.82952247%20582.79669438%2044.23546826%20584.52158815%2045.6328125%20586.2578125%20C52.58380181%20594.77490762%2060.3153432%20602.52792719%2068.0625%20610.3125%20C68.61740112%20610.87266815%2069.17230225%20611.4328363%2069.74401855%20612.00997925%20C76.82376689%20619.14160393%2084.05957504%20625.81458446%2092%20632%20C92.99277954%20632.78177612%2092.99277954%20632.78177612%2094.00561523%20633.5793457%20C111.43895136%20647.13119871%20132.57311989%20659.96119272%20155%20662%20C156.03253906%20662.09667969%20156.03253906%20662.09667969%20157.0859375%20662.1953125%20C171.17882942%20662.89761608%20183.82657529%20657.96254698%20194.42578125%20648.93359375%20C213.53277156%20630.98265663%20220.05797115%20603.13680243%20223%20578%20C223.0942627%20577.23872803%20223.18852539%20576.47745605%20223.28564453%20575.69311523%20C224.30809936%20566.26330153%20224.24377151%20556.78634308%20224.25%20547.3125%20C224.25067474%20546.38648987%20224.25134949%20545.46047974%20224.25204468%20544.50640869%20C224.15723054%20461.98974974%20199.62960455%20378.76788075%20117%20198%20C116.13109131%20196.51161621%20116.13109131%20196.51161621%20115.24462891%20194.99316406%20C95.42573108%20161.10151865%2073.1291879%20128.37763368%2047%2099%20C46.53980469%2098.48195801%2046.07960938%2097.96391602%2045.60546875%2097.43017578%20C33.40520043%2083.78219957%2020.67236478%2070.00947655%206%2059%20C5.44812012%2058.57702637%204.89624023%2058.15405273%204.32763672%2057.71826172%20C-23.91767864%2036.09186485%20-65.09252027%2012.92141784%20-97%2041%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(351%2C55)%22%2F%3E%3Cpath%20d%3D%22M0%200%20C1.70922134%200.00273422%201.70922134%200.00273422%203.45297241%200.00552368%20C19.86723149%200.04969716%2035.99968698%200.32877255%2052.1875%203.3125%20C53.6418042%203.56990967%2053.6418042%203.56990967%2055.12548828%203.83251953%20C85.41033881%209.34198917%20113.04966476%2020.48213469%20135.1875%2042.3125%20C135.991875%2043.10398438%20136.79625%2043.89546875%20137.625%2044.7109375%20C155.28067894%2063.16357417%20162.62882282%2087.95066704%20162.40234375%20113.08984375%20C160.89241328%20152.77006611%20138.82429891%20188.41421484%20113.1875%20217.3125%20C112.39859375%20218.21226562%20111.6096875%20219.11203125%20110.796875%20220.0390625%20C104.64653914%20226.90500347%2098.17620421%20233.4553882%2091.6875%20240%20C90.82141113%20240.87914062%2089.95532227%20241.75828125%2089.06298828%20242.6640625%20C83.85408423%20247.8798294%2078.47336542%20252.6875338%2072.70068359%20257.27294922%20C70.14732301%20259.34510527%2067.72571078%20261.51705378%2065.3125%20263.75%20C59.5516552%20268.9781021%2053.43064758%20273.68344966%2047.1875%20278.3125%20C46.42646973%20278.87678711%2045.66543945%20279.44107422%2044.88134766%20280.02246094%20C42.42656959%20281.83535529%2039.96487242%20283.63835884%2037.5%20285.4375%20C36.70916016%20286.01854492%2035.91832031%20286.59958984%2035.10351562%20287.19824219%20C33.99459961%20288.00116699%2033.99459961%20288.00116699%2032.86328125%20288.8203125%20C32.20239502%20289.30129395%2031.54150879%20289.78227539%2030.8605957%20290.27783203%20C29.1875%20291.3125%2029.1875%20291.3125%2027.1875%20291.3125%20C25.44653119%20285.12323147%2023.72079432%20278.92986304%2022.00561523%20272.73339844%20C21.42025586%20270.62565028%2020.83140766%20268.51886781%2020.23901367%20266.41308594%20C19.3884387%20263.387235%2018.55044404%20260.35814048%2017.71484375%20257.328125%20C17.44719711%20256.38632385%2017.17955048%20255.44452271%2016.90379333%20254.47418213%20C16.66346878%20253.59357117%2016.42314423%20252.71296021%2016.17553711%20251.80566406%20C15.96013779%20251.03289124%2015.74473846%20250.26011841%2015.52281189%20249.46392822%20C15.14884273%20247.06446721%2015.36816604%20245.58617701%2016.1875%20243.3125%20C17.68701172%20241.71606445%2017.68701172%20241.71606445%2019.6171875%20240.17578125%20C20.32439941%20239.6034375%2021.03161133%20239.03109375%2021.76025391%20238.44140625%20C22.51999512%20237.84199219%2023.27973633%20237.24257813%2024.0625%20236.625%20C24.83899902%20235.99851562%2025.61549805%20235.37203125%2026.41552734%20234.7265625%20C28.66564244%20232.9126322%2030.9245509%20231.11038055%2033.1875%20229.3125%20C51.65044065%20214.61315879%2069.76893967%20198.05662843%2084.1875%20179.3125%20C84.99445313%20178.31089844%2085.80140625%20177.30929687%2086.6328125%20176.27734375%20C103.10115485%20155.69823521%20117.45875735%20130.44246817%20115.41064453%20103.29052734%20C113.89969626%2089.89697935%20106.5708281%2077.7543711%2096.1875%2069.3125%20C50.84779339%2036.80362193%20-15.11010804%2044.82695611%20-66.8125%2051.3125%20C-67.26351074%2050.50752075%20-67.26351074%2050.50752075%20-67.72363281%2049.6862793%20C-73.90667613%2038.68135015%20-80.21561981%2027.81859818%20-87.15332031%2017.26831055%20C-87.63381836%2016.52750244%20-88.11431641%2015.78669434%20-88.609375%2015.0234375%20C-89.03573242%2014.37681152%20-89.46208984%2013.73018555%20-89.90136719%2013.06396484%20C-90.8125%2011.3125%20-90.8125%2011.3125%20-90.8125%208.3125%20C-85.25345561%207.48585606%20-79.69313094%206.66857653%20-74.1315918%205.85888672%20C-72.25135799%205.58393259%20-70.37145635%205.30669444%20-68.49194336%205.02685547%20C-45.63037934%201.6267732%20-23.11859013%20-0.07714722%200%200%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(599.8125%2C178.6875)%22%2F%3E%3Cpath%20d%3D%22M0%200%20C0.30591064%200.93344238%200.61182129%201.86688477%200.92700195%202.82861328%20C14.62554428%2044.55955251%2029.81045303%2085.41627121%2048.64306641%20125.13037109%20C49.95739467%20127.9098987%2051.25252374%20130.69759959%2052.54296875%20133.48828125%20C57.3907981%20143.90203064%2062.60475701%20154.02025046%2068.33007812%20163.98339844%20C68.82314453%20164.85770508%2069.31621094%20165.73201172%2069.82421875%20166.6328125%20C70.26854248%20167.40512207%2070.71286621%20168.17743164%2071.1706543%20168.97314453%20C72%20171%2072%20171%2071%20174%20C68.4314031%20174.83458717%2066.01158717%20175.45959402%2063.37890625%20176.0078125%20C62.60498032%20176.17876434%2061.83105438%20176.34971619%2061.03367615%20176.52584839%20C59.38814441%20176.88658563%2057.74119443%20177.24090302%2056.09301758%20177.58935547%20C53.60097524%20178.1168558%2051.11391525%20178.66394538%2048.62695312%20179.21484375%20C47.02369463%20179.56368388%2045.42018554%20179.91137462%2043.81640625%20180.2578125%20C43.0837001%20180.41823029%2042.35099396%20180.57864807%2041.59608459%20180.743927%20C36.09168354%20181.89898309%2030.60242098%20182.5300317%2025%20183%20C1.4093671%20136.50789875%20-19.21134818%2089.37999875%20-36%2040%20C-36.40025391%2038.84306641%20-36.80050781%2037.68613281%20-37.21289062%2036.49414062%20C-37.58091797%2035.41841797%20-37.94894531%2034.34269531%20-38.328125%2033.234375%20C-38.65200195%2032.29303711%20-38.97587891%2031.35169922%20-39.30957031%2030.38183594%20C-40%2028%20-40%2028%20-40%2025%20C-37.69604492%2023.11816406%20-37.69604492%2023.11816406%20-34.48046875%2021.015625%20C-33.90726395%2020.63694275%20-33.33405914%2020.2582605%20-32.7434845%2019.86810303%20C-30.89774697%2018.65221334%20-29.0428757%2017.45111797%20-27.1875%2016.25%20C-25.97920259%2015.45666524%20-24.77151303%2014.66240386%20-23.56445312%2013.8671875%20C-20.61796982%2011.93025924%20-17.66086966%2010.01041995%20-14.69818115%208.09838867%20C-13.03828654%207.02476385%20-11.38357705%205.94313591%20-9.72900391%204.86132812%20C-8.74206543%204.22130859%20-7.75512695%203.58128906%20-6.73828125%202.921875%20C-5.43370972%202.07254395%20-5.43370972%202.07254395%20-4.1027832%201.20605469%20C-2%200%20-2%200%200%200%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(251%2C360)%22%2F%3E%3Cpath%20d%3D%22M0%200%20C10.29092085%208.16068457%2017.22113164%2019.03486242%2019.56640625%2032.03515625%20C21.17355653%2047.52386592%2018.40957959%2061.6225557%208.56640625%2074.03515625%20C-0.40096143%2083.87284037%20-12.22666354%2090.64036746%20-25.6953125%2091.37109375%20C-41.18272965%2091.68829547%20-54.16485165%2088.48391485%20-65.90625%2077.78125%20C-76.57145411%2066.68872552%20-80.87001224%2054.06128469%20-80.79711914%2038.97241211%20C-80.47307586%2024.87148866%20-74.89623355%2012.98177943%20-64.74609375%203.22265625%20C-46.27854663%20-12.4621098%20-19.94599553%20-13.67476549%200%200%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(430.43359375%2C358.96484375)%22%2F%3E%3C%2Fsvg%3E");
            -webkit-mask-size: contain;
            -webkit-mask-repeat: no-repeat;
            mask-image: url("data:image/svg+xml,%3C%3Fxml%20version%3D%221.0%22%20encoding%3D%22UTF-8%22%3F%3E%3Csvg%20version%3D%221.1%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22800%22%20height%3D%22800%22%3E%3Cpath%20d%3D%22M0%200%20C0.90443848%200.48339844%200.90443848%200.48339844%201.82714844%200.9765625%20C14.85118148%207.96818744%2026.63679106%2016.57389821%2038%2026%20C38.93972656%2026.75410156%2039.87945312%2027.50820312%2040.84765625%2028.28515625%20C49.37711471%2035.25835797%2057.15558953%2042.96724258%2064.9375%2050.75%20C65.48165558%2051.29324921%2066.02581116%2051.83649841%2066.5864563%2052.39620972%20C72.60614304%2058.41703124%2078.49973411%2064.49438872%2084%2071%20C84.87690064%2072.00972599%2085.75446461%2073.01887645%2086.6328125%2074.02734375%20C94.10855675%2082.75685702%20101.11296321%2091.80105352%20108%20101%20C108.598125%20101.79841309%20109.19625%20102.59682617%20109.8125%20103.41943359%20C116.80704473%20112.77945333%20123.65690583%20122.18210325%20130%20132%20C130.7986758%20133.210166%20131.59821063%20134.41976534%20132.3984375%20135.62890625%20C181.91686895%20210.82356142%20219.60304937%20294.77375694%20269%20513%20C269.08677002%20514.04099854%20269.08677002%20514.04099854%20269.17529297%20515.10302734%20C273.40743651%20568.21203338%20270.04786871%20630.71050048%20234.31640625%20673.46826172%20C218.5644233%20691.7968858%20197.92029191%20703.4537259%20174%20707%20C126.79038057%20709.93995654%2089.22760593%20689.95638613%2054%20660%20C46.22008093%20653.06706864%2038.70211316%20645.88860048%2031.33520508%20638.52050781%20C29.80762584%20636.99513287%2028.27216418%20635.47799328%2026.73632812%20633.9609375%20C21.11818616%20628.37430092%2015.89958633%20622.64500172%2010.95043945%20616.44287109%20C8.88416272%20613.85491703%206.73650668%20611.35865975%204.55297852%20608.87011719%20C-2.42410706%20600.91127471%20-8.76403025%20592.54551611%20-15%20584%20C-15.54865723%20583.25105469%20-16.09731445%20582.50210938%20-16.66259766%20581.73046875%20C-36%20555.30324074%20-36%20555.30324074%20-36%20552%20C-36.83917969%20552.18792114%20-36.83917969%20552.18792114%20-37.6953125%20552.37963867%20C-55.03320614%20556.22108315%20-72.46317606%20559.29004288%20-90.0491333%20561.72857666%20C-91.88355733%20561.98379938%20-93.71696559%20562.24629282%20-95.55029297%20562.50927734%20C-114.1242319%20565.07239061%20-132.65345151%20565.30892503%20-151.375%20565.375%20C-152.55562012%20565.38294586%20-153.73624023%20565.39089172%20-154.95263672%20565.39907837%20C-176.04067191%20565.5081026%20-197.01635657%20564.23938178%20-217.5625%20559.1875%20C-218.64128418%20558.92888184%20-219.72006836%20558.67026367%20-220.83154297%20558.40380859%20C-244.50347183%20552.54701936%20-266.26920094%20541.94678414%20-284%20525%20C-284.67546875%20524.39929688%20-285.3509375%20523.79859375%20-286.046875%20523.1796875%20C-302.16089079%20508.29033691%20-312.13398375%20484.83082631%20-313%20463%20C-313.0515625%20461.94167969%20-313.103125%20460.88335938%20-313.15625%20459.79296875%20C-314.20638828%20418.70630857%20-292.58949175%20379.51339505%20-265.5625%20349.8125%20C-264.84191406%20349.05582031%20-264.12132812%20348.29914063%20-263.37890625%20347.51953125%20C-261.47664507%20345.50482113%20-259.66944%20343.46125165%20-257.8671875%20341.359375%20C-253.33344888%20336.15315923%20-248.452504%20331.3066511%20-243.5625%20326.4375%20C-242.20801758%20325.0772168%20-242.20801758%20325.0772168%20-240.82617188%20323.68945312%20C-235.71288041%20318.58356687%20-230.50689901%20313.6774966%20-225%20309%20C-223.99047314%20308.12287011%20-222.98133049%20307.24529774%20-221.97265625%20306.3671875%20C-213.24314249%20298.89144283%20-204.19900247%20291.88698521%20-195%20285%20C-194.22285645%20284.41782715%20-193.44571289%20283.8356543%20-192.64501953%20283.23583984%20C-181.93442056%20275.23296428%20-171.07736964%20267.48677396%20-160%20260%20C-160.18792114%20259.0402124%20-160.18792114%20259.0402124%20-160.37963867%20258.06103516%20C-174.74526916%20184.08943946%20-188.36754362%2092.99252928%20-145%2026%20C-142.20558897%2022.1255727%20-139.20763028%2018.53805179%20-136%2015%20C-135.55672363%2014.50757812%20-135.11344727%2014.01515625%20-134.65673828%2013.5078125%20C-99.0488211%20-25.55802633%20-43.69866288%20-23.76554162%200%200%20Z%20M-97%2041%20C-97.66773438%2041.56203125%20-98.33546875%2042.1240625%20-99.0234375%2042.703125%20C-112.77090035%2055.2008185%20-118.81230196%2073.78700551%20-122.75%2091.375%20C-122.94883789%2092.25865234%20-123.14767578%2093.14230469%20-123.35253906%2094.05273438%20C-126.80102984%20110.53214312%20-127.37435587%20126.97248488%20-127.3125%20143.75%20C-127.31067719%20144.78013214%20-127.30885437%20145.81026428%20-127.30697632%20146.87161255%20C-127.21907393%20176.50044259%20-123.981402%20205.96147608%20-118%20235%20C-109.73371441%20230.91816518%20-101.51551783%20226.76515603%20-93.375%20222.4375%20C-49.7037996%20199.36463977%20-4.67667545%20180.13321333%2042%20164%20C42.95680664%20163.66822754%2043.91361328%20163.33645508%2044.89941406%20162.99462891%20C47.45116875%20162.11350318%2050.00562334%20161.24113638%2052.5625%20160.375%20C53.28880615%20160.12693604%2054.0151123%20159.87887207%2054.76342773%20159.62329102%20C57.64137939%20158.6656211%2059.94376139%20158%2063%20158%20C64.45117188%20159.64208984%2064.45117188%20159.64208984%2065.96875%20161.9609375%20C66.53513184%20162.81727783%2067.10151367%20163.67361816%2067.68505859%20164.5559082%20C68.58345459%20165.95135864%2068.58345459%20165.95135864%2069.5%20167.375%20C70.11568848%20168.31496826%2070.73137695%20169.25493652%2071.36572266%20170.22338867%20C77.10173717%20179.03168657%2082.60370059%20187.98047098%2088%20197%20C87.46665039%20197.08709229%2086.93330078%20197.17418457%2086.38378906%20197.26391602%20C77.96272739%20198.78404787%2069.88954493%20201.35326033%2061.75%20203.9375%20C60.60300125%20204.30006393%2060.60300125%20204.30006393%2059.43283081%20204.66995239%20C25.60206981%20215.39126151%20-6.86313218%20228.97426743%20-39%20244%20C-39.96244629%20244.44698242%20-40.92489258%20244.89396484%20-41.91650391%20245.35449219%20C-55.31910524%20251.59003506%20-68.35994065%20258.30901121%20-81.27490234%20265.49707031%20C-83.97944199%20266.98866197%20-86.69881389%20268.4483094%20-89.42578125%20269.8984375%20C-119.4307379%20285.90197806%20-148.3598082%20304.83225844%20-175%20326%20C-175.95737061%20326.76014404%20-175.95737061%20326.76014404%20-176.93408203%20327.53564453%20C-184.62596704%20333.66520176%20-192.17375411%20339.8821461%20-199.375%20346.5859375%20C-201.48259294%20348.52417029%20-203.6179584%20350.40346901%20-205.78515625%20352.2734375%20C-216.78467369%20361.86996843%20-227.12512405%20372.4099085%20-236%20384%20C-237.03512725%20385.29663667%20-238.0717018%20386.59211866%20-239.109375%20387.88671875%20C-256.42681354%20409.71091876%20-270.7994235%20435.27289704%20-268%20464%20C-265.44165395%20478.23841405%20-257.43090461%20489.78327236%20-245.90625%20498.28125%20C-198.24048118%20531.19153352%20-126.07640797%20522.51684312%20-72.22851562%20512.78613281%20C-35.73742442%20506.06002974%20-0.25157799%20496.52328367%2035%20485%20C35.63959656%20484.79159485%2036.27919312%20484.5831897%2036.93817139%20484.36846924%20C87.5309297%20467.85980962%20137.70105954%20446.25083466%20184%20420%20C184.92780487%20424.39541079%20185.85392034%20428.79116657%20186.77734375%20433.1875%20C187.63969196%20437.29270334%20188.50820325%20441.39656112%20189.37890625%20445.5%20C189.83605353%20447.66664219%20190.29308647%20449.8333085%20190.75%20452%20C190.97260498%20453.04414063%20191.19520996%20454.08828125%20191.42456055%20455.1640625%20C191.62992432%20456.14117187%20191.83528809%20457.11828125%20192.046875%20458.125%20C192.32289551%20459.42824219%20192.32289551%20459.42824219%20192.60449219%20460.7578125%20C193%20463%20193%20463%20193%20466%20C139.64132236%20494.35175525%2084.21775868%20516.52724498%2026.68211365%20534.85743713%20C21.43997769%20536.52844268%2016.21566989%20538.2481344%2011%20540%20C14.05819299%20545.6240915%2017.56210342%20550.73728342%2021.375%20555.875%20C21.98714355%20556.70217529%2022.59928711%20557.52935059%2023.22998047%20558.3815918%20C29.03706645%20566.16172169%2035.13485303%20573.67271468%2041.39746094%20581.08886719%20C42.82952247%20582.79669438%2044.23546826%20584.52158815%2045.6328125%20586.2578125%20C52.58380181%20594.77490762%2060.3153432%20602.52792719%2068.0625%20610.3125%20C68.61740112%20610.87266815%2069.17230225%20611.4328363%2069.74401855%20612.00997925%20C76.82376689%20619.14160393%2084.05957504%20625.81458446%2092%20632%20C92.99277954%20632.78177612%2092.99277954%20632.78177612%2094.00561523%20633.5793457%20C111.43895136%20647.13119871%20132.57311989%20659.96119272%20155%20662%20C156.03253906%20662.09667969%20156.03253906%20662.09667969%20157.0859375%20662.1953125%20C171.17882942%20662.89761608%20183.82657529%20657.96254698%20194.42578125%20648.93359375%20C213.53277156%20630.98265663%20220.05797115%20603.13680243%20223%20578%20C223.0942627%20577.23872803%20223.18852539%20576.47745605%20223.28564453%20575.69311523%20C224.30809936%20566.26330153%20224.24377151%20556.78634308%20224.25%20547.3125%20C224.25067474%20546.38648987%20224.25134949%20545.46047974%20224.25204468%20544.50640869%20C224.15723054%20461.98974974%20199.62960455%20378.76788075%20117%20198%20C116.13109131%20196.51161621%20116.13109131%20196.51161621%20115.24462891%20194.99316406%20C95.42573108%20161.10151865%2073.1291879%20128.37763368%2047%2099%20C46.53980469%2098.48195801%2046.07960938%2097.96391602%2045.60546875%2097.43017578%20C33.40520043%2083.78219957%2020.67236478%2070.00947655%206%2059%20C5.44812012%2058.57702637%204.89624023%2058.15405273%204.32763672%2057.71826172%20C-23.91767864%2036.09186485%20-65.09252027%2012.92141784%20-97%2041%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(351%2C55)%22%2F%3E%3Cpath%20d%3D%22M0%200%20C1.70922134%200.00273422%201.70922134%200.00273422%203.45297241%200.00552368%20C19.86723149%200.04969716%2035.99968698%200.32877255%2052.1875%203.3125%20C53.6418042%203.56990967%2053.6418042%203.56990967%2055.12548828%203.83251953%20C85.41033881%209.34198917%20113.04966476%2020.48213469%20135.1875%2042.3125%20C135.991875%2043.10398438%20136.79625%2043.89546875%20137.625%2044.7109375%20C155.28067894%2063.16357417%20162.62882282%2087.95066704%20162.40234375%20113.08984375%20C160.89241328%20152.77006611%20138.82429891%20188.41421484%20113.1875%20217.3125%20C112.39859375%20218.21226562%20111.6096875%20219.11203125%20110.796875%20220.0390625%20C104.64653914%20226.90500347%2098.17620421%20233.4553882%2091.6875%20240%20C90.82141113%20240.87914062%2089.95532227%20241.75828125%2089.06298828%20242.6640625%20C83.85408423%20247.8798294%2078.47336542%20252.6875338%2072.70068359%20257.27294922%20C70.14732301%20259.34510527%2067.72571078%20261.51705378%2065.3125%20263.75%20C59.5516552%20268.9781021%2053.43064758%20273.68344966%2047.1875%20278.3125%20C46.42646973%20278.87678711%2045.66543945%20279.44107422%2044.88134766%20280.02246094%20C42.42656959%20281.83535529%2039.96487242%20283.63835884%2037.5%20285.4375%20C36.70916016%20286.01854492%2035.91832031%20286.59958984%2035.10351562%20287.19824219%20C33.99459961%20288.00116699%2033.99459961%20288.00116699%2032.86328125%20288.8203125%20C32.20239502%20289.30129395%2031.54150879%20289.78227539%2030.8605957%20290.27783203%20C29.1875%20291.3125%2029.1875%20291.3125%2027.1875%20291.3125%20C25.44653119%20285.12323147%2023.72079432%20278.92986304%2022.00561523%20272.73339844%20C21.42025586%20270.62565028%2020.83140766%20268.51886781%2020.23901367%20266.41308594%20C19.3884387%20263.387235%2018.55044404%20260.35814048%2017.71484375%20257.328125%20C17.44719711%20256.38632385%2017.17955048%20255.44452271%2016.90379333%20254.47418213%20C16.66346878%20253.59357117%2016.42314423%20252.71296021%2016.17553711%20251.80566406%20C15.96013779%20251.03289124%2015.74473846%20250.26011841%2015.52281189%20249.46392822%20C15.14884273%20247.06446721%2015.36816604%20245.58617701%2016.1875%20243.3125%20C17.68701172%20241.71606445%2017.68701172%20241.71606445%2019.6171875%20240.17578125%20C20.32439941%20239.6034375%2021.03161133%20239.03109375%2021.76025391%20238.44140625%20C22.51999512%20237.84199219%2023.27973633%20237.24257813%2024.0625%20236.625%20C24.83899902%20235.99851562%2025.61549805%20235.37203125%2026.41552734%20234.7265625%20C28.66564244%20232.9126322%2030.9245509%20231.11038055%2033.1875%20229.3125%20C51.65044065%20214.61315879%2069.76893967%20198.05662843%2084.1875%20179.3125%20C84.99445313%20178.31089844%2085.80140625%20177.30929687%2086.6328125%20176.27734375%20C103.10115485%20155.69823521%20117.45875735%20130.44246817%20115.41064453%20103.29052734%20C113.89969626%2089.89697935%20106.5708281%2077.7543711%2096.1875%2069.3125%20C50.84779339%2036.80362193%20-15.11010804%2044.82695611%20-66.8125%2051.3125%20C-67.26351074%2050.50752075%20-67.26351074%2050.50752075%20-67.72363281%2049.6862793%20C-73.90667613%2038.68135015%20-80.21561981%2027.81859818%20-87.15332031%2017.26831055%20C-87.63381836%2016.52750244%20-88.11431641%2015.78669434%20-88.609375%2015.0234375%20C-89.03573242%2014.37681152%20-89.46208984%2013.73018555%20-89.90136719%2013.06396484%20C-90.8125%2011.3125%20-90.8125%2011.3125%20-90.8125%208.3125%20C-85.25345561%207.48585606%20-79.69313094%206.66857653%20-74.1315918%205.85888672%20C-72.25135799%205.58393259%20-70.37145635%205.30669444%20-68.49194336%205.02685547%20C-45.63037934%201.6267732%20-23.11859013%20-0.07714722%200%200%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(599.8125%2C178.6875)%22%2F%3E%3Cpath%20d%3D%22M0%200%20C0.30591064%200.93344238%200.61182129%201.86688477%200.92700195%202.82861328%20C14.62554428%2044.55955251%2029.81045303%2085.41627121%2048.64306641%20125.13037109%20C49.95739467%20127.9098987%2051.25252374%20130.69759959%2052.54296875%20133.48828125%20C57.3907981%20143.90203064%2062.60475701%20154.02025046%2068.33007812%20163.98339844%20C68.82314453%20164.85770508%2069.31621094%20165.73201172%2069.82421875%20166.6328125%20C70.26854248%20167.40512207%2070.71286621%20168.17743164%2071.1706543%20168.97314453%20C72%20171%2072%20171%2071%20174%20C68.4314031%20174.83458717%2066.01158717%20175.45959402%2063.37890625%20176.0078125%20C62.60498032%20176.17876434%2061.83105438%20176.34971619%2061.03367615%20176.52584839%20C59.38814441%20176.88658563%2057.74119443%20177.24090302%2056.09301758%20177.58935547%20C53.60097524%20178.1168558%2051.11391525%20178.66394538%2048.62695312%20179.21484375%20C47.02369463%20179.56368388%2045.42018554%20179.91137462%2043.81640625%20180.2578125%20C43.0837001%20180.41823029%2042.35099396%20180.57864807%2041.59608459%20180.743927%20C36.09168354%20181.89898309%2030.60242098%20182.5300317%2025%20183%20C1.4093671%20136.50789875%20-19.21134818%2089.37999875%20-36%2040%20C-36.40025391%2038.84306641%20-36.80050781%2037.68613281%20-37.21289062%2036.49414062%20C-37.58091797%2035.41841797%20-37.94894531%2034.34269531%20-38.328125%2033.234375%20C-38.65200195%2032.29303711%20-38.97587891%2031.35169922%20-39.30957031%2030.38183594%20C-40%2028%20-40%2028%20-40%2025%20C-37.69604492%2023.11816406%20-37.69604492%2023.11816406%20-34.48046875%2021.015625%20C-33.90726395%2020.63694275%20-33.33405914%2020.2582605%20-32.7434845%2019.86810303%20C-30.89774697%2018.65221334%20-29.0428757%2017.45111797%20-27.1875%2016.25%20C-25.97920259%2015.45666524%20-24.77151303%2014.66240386%20-23.56445312%2013.8671875%20C-20.61796982%2011.93025924%20-17.66086966%2010.01041995%20-14.69818115%208.09838867%20C-13.03828654%207.02476385%20-11.38357705%205.94313591%20-9.72900391%204.86132812%20C-8.74206543%204.22130859%20-7.75512695%203.58128906%20-6.73828125%202.921875%20C-5.43370972%202.07254395%20-5.43370972%202.07254395%20-4.1027832%201.20605469%20C-2%200%20-2%200%200%200%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(251%2C360)%22%2F%3E%3Cpath%20d%3D%22M0%200%20C10.29092085%208.16068457%2017.22113164%2019.03486242%2019.56640625%2032.03515625%20C21.17355653%2047.52386592%2018.40957959%2061.6225557%208.56640625%2074.03515625%20C-0.40096143%2083.87284037%20-12.22666354%2090.64036746%20-25.6953125%2091.37109375%20C-41.18272965%2091.68829547%20-54.16485165%2088.48391485%20-65.90625%2077.78125%20C-76.57145411%2066.68872552%20-80.87001224%2054.06128469%20-80.79711914%2038.97241211%20C-80.47307586%2024.87148866%20-74.89623355%2012.98177943%20-64.74609375%203.22265625%20C-46.27854663%20-12.4621098%20-19.94599553%20-13.67476549%200%200%20Z%20%22%20fill%3D%22%23588EDD%22%20transform%3D%22translate(430.43359375%2C358.96484375)%22%2F%3E%3C%2Fsvg%3E");
            mask-size: 100% 100%;
            mask-repeat: no-repeat;
            z-index: 10;
            filter: drop-shadow(0 0 2px #000) drop-shadow(0 0 1px #000);
        }

        #bb-results-table { width: 100%; border-collapse: collapse; white-space: nowrap; }
        #bb-results-table th, #bb-results-table td { padding: 4px; border: 1px solid #555; text-align:left; }
        #bb-results-table .bb-portal-link { display: inline-block; max-width: 200px; white-space: normal; word-break: break-word; vertical-align: top; }
        #bb-results-table .enl { color: #00ff00; }
        #bb-results-table .res { color: #0088ff; }
        #bb-results-table .neu { color: #ffffff; }
        #bb-results-table .nia { color: #ffd700; font-weight: bold; }
        .bb-del-btn { background: #600; border: 0; color: white; cursor: pointer; }
        #bb-recorder-dialog label { margin-right: 10px; }

        /* Progress Bar & Countdown */
        .bb-progress-container {
            display: flex;
            flex-direction: column;
            align-items: center;
            margin-top: 15px; /* マーカー本体の下に配置するための隙間 */
            pointer-events: none;
            width: 60px;
        }
        .bb-checkpoints-row {
            display: flex;
            gap: 2px;
            margin-bottom: 2px;
        }
        .bb-progress-item {
            width: 8px;
            height: 8px;
            border: 1px solid rgba(255, 255, 255, 0.5);
            background: #444; /* 非アクティブ / 未到達 */
            box-shadow: 0 0 2px #000;
        }
        .bb-progress-item.active { background: #bbb; border-color: #fff; box-shadow: 0 0 4px #fff; }
        .bb-progress-item.done { background: #ffd700; border-color: #ffd700; box-shadow: 0 0 4px #ffd700; } /* 終了はゴールド */

        .bb-countdown {
            font-size: 11px;
            font-weight: bold;
            font-family: monospace;
            padding: 1px 4px;
            border-radius: 3px;
            color: #fff;
            text-shadow: 1px 1px 1px #000;
            background: rgba(0, 0, 0, 0.7);
            border: 1px solid #888;
        }
        .bb-countdown.rare {
            border-color: #d088ff;
            color: #ebd3ff;
            box-shadow: 0 0 4px #d088ff;
        }
        .bb-countdown.vrare {
            border-color: #ff88ff;
            color: #ffccff;
            box-shadow: 0 0 4px #ff88ff;
        }
        .bb-countdown.done {
            display: none;
        }
      `;
      $("<style>").html(css).appendTo("head");
    };

    self.start = function () {
      self.addCss();
      self.initDB();
      worker = self.setupWorker();

      if (window.L && window.L.MarkerClusterGroup) {
        self.layerGroup = new L.MarkerClusterGroup({
          showCoverageOnHover: false,
          maxClusterRadius: 60,
          disableClusteringAtZoom: 17,
          spiderfyOnMaxZoom: true,
          removeOutsideVisibleBounds: true
        });
        // 進行状況レイヤーは独立してON/OFFできるようにするがクラスターにはしない（重なりを避けるため）
        self.progressLayerGroup = new L.FeatureGroup();
      } else {
        self.layerGroup = new L.FeatureGroup();
        self.progressLayerGroup = new L.FeatureGroup();
      }

      window.addLayerGroup("Battle Beacons", self.layerGroup, true);
      window.addLayerGroup("Battle Beacon Progress", self.progressLayerGroup, true);

      // タイマー管理用配列
      self.activeTimers = [];

      $("#toolbox").append(
        '<a onclick="window.plugin.battleBeaconRecorder.showDialog();">Battle Beacons</a>',
      );

      window.addHook("publicChatDataAvailable", self.onPublicChatDataAvailable);
      window.addHook("portalDetailsUpdated", self.onPortalDetailsUpdated);
    };

    // PLUGIN END //////////////////////////////////////////////////////////

    const setup = self.start;
    setup.info = plugin_info;
    if (!window.bootPlugins) window.bootPlugins = [];
    window.bootPlugins.push(setup);
    if (window.iitcLoaded && typeof setup === "function") {
      setup();
    }
  };

  const script = document.createElement("script");
  const info = {};
  if (typeof GM_info !== "undefined" && GM_info && GM_info.script) {
    info.script = {
      version: GM_info.script.version,
      name: GM_info.script.name,
      description: GM_info.script.description,
    };
  }
  script.appendChild(
    document.createTextNode(`(${wrapper})(${JSON.stringify(info)});`),
  );
  (document.body || document.head || document.documentElement).appendChild(
    script,
  );
})();