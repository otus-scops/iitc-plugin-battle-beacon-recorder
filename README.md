# IITC Plugin: Battle Beacon Recorder

IITC (Ingress Intel Total Conversion) 用のプラグインです。
COMMに流れる Rare および Very Rare Battle Beacon の勝敗ログを自動的に収集・記録し、マップ上に統計情報を表示します。

## 主な機能

1. 自動記録 (Auto Recording)

   - IITCを起動中、COMM（AllまたはAlerts）に流れるバトルビーコンの終了ログ (Enlightened won a CAT-II...) を検知し、自動的にデータベースへ保存します。

   - Web Worker を使用しているため、大量のログ処理でもIITCの動作を重くしません。

   - 過去のログを遡ってCOMMを読み込んだ場合でも、重複チェックを行い正しく記録します。

1. マップ表示 (Markers)

   - バトルビーコンが記録されたポータル上に、独自のマーカーを表示します。

   - デザイン: 発光するひし形（Diamond Shape）のデザインで、視認性を高めています。背景は陣営色（半透明）で表示されます。

   - 色分け: 最後に勝利した陣営の色（Enlightened: 緑 / Resistance: 青 / Neutral: 灰）で表示されます。

   - カウント: そのポータルでの記録回数が数字で表示されます。

   - クラスタリング: マーカー数が増えても動作が重くならないよう、近接するマーカーを自動的にまとめる機能（MarkerCluster）に対応しています。ズームレベルを上げると個別に展開されます。

1. データ閲覧・管理 (Log Viewer)

サイドバーの Toolbox -> Battle Beacons、またはポータル詳細画面の Battle Beacon Logs リンクから管理画面を開けます。

   - フィルタリング:

      * 期間 (From/To)

      * カテゴリー (CAT-I ～ VI)

      * 現在表示中のマップ範囲 (Current View)

      * 特定ポータル (Portal Filter)

   - ポータル詳細連携:

      * ログ一覧のポータル名をクリックすると、マップが移動し、そのポータルが選択されます。

      * ポータル詳細画面からログを開くと、そのポータルのログのみに絞り込まれた状態で表示されます（ログにGUIDが含まれていない場合でも、座標ベースで照合する機能付き）。

   - データ管理:

      * Export: 記録データを CSV形式 でバックアップ・出力できます。Excel等での分析にも便利です。

      * Import: CSVファイルを読み込み、データを復元できます。

         - Merge: 既存データを残し、CSVのデータを追加・更新します。

         - Replace: 既存データを全て削除し、CSVのデータに置き換えます。

      * Delete: 個別削除、指定日より古いデータの削除、全削除が可能です。

## インストール方法

1. IITC (Desktop または Mobile) がインストールされている環境を用意します。

1. [battle-beacon-recorder.user.js](https://github.com/otus-scops/iitc-plugin-battle-beacon-recorder/raw/refs/heads/main/iitc-plugin-battle-beacon-recorder.user.js) をブラウザにインストールします（Tampermonkey などのユーザースクリプト管理拡張機能を使用）。

1. IITC をリロードすると有効になります。

## 技術的仕様

- データ保存: ブラウザの IndexedDB を使用しています。Local Storage よりも大容量のデータを永続的に保存可能です。

- ログ解析: ログにポータルのGUIDが含まれていない場合（COMMの仕様による）、ポータルの座標（緯度・経度）を利用してログとポータルを紐付けるフォールバック機能を搭載しています。

## 注意事項

- ブラウザのキャッシュやデータを完全に削除すると、保存されたログも消える場合があります（IndexedDBの仕様）。重要なデータは定期的に Export することをお勧めします。

- COMMの受信範囲外のデータは記録できません。

## ライセンス

Apache License 2.0