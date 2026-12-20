'use strict';

// 入力欄の「例）…」を、お店の業種に合わせて出し分ける。
// - 業種は tenants.industry（設定画面で選ぶ）。未設定のお店は今までの例文のまま（LEGACY）。知らない値は 'other'。
// - ここにあるのは入力欄の見本だけ。お客様に届く文には使わない。
// - 絵文字・料金の断定・効果の約束は入れない（selftestで確かめる）。
// 業種を足すときは INDUSTRIES に1件足し、足りないキーは自動で 'other' の文になる。

const KEYS = ['ai_text', 'broadcast_text', 'birthday_text', 'card_name', 'card_reward', 'ticket_name', 'form_name', 'form_tag', 'form_opts', 'tag_visited'];

const INDUSTRIES = {
  other: {
    name: 'そのほか（どの業種でも）',
    ex: {
      ai_text: '例) 岡山市の「◯◯店」です。得意なこと・人気のメニュー・営業時間は平日10時〜19時…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）今月のお知らせです。くわしくはこちら→ …',
      birthday_text: '例) お誕生日おめでとうございます\nいつもご利用ありがとうございます。\nお誕生日の月に、ささやかな特典をご用意しています。\nぜひこの機会にご来店ください',
      card_name: '例) ◯◯店ポイントカード',
      card_reward: '例) 次回のご利用で特典をプレゼント。スタッフへお声がけください。',
      ticket_name: '例) 5回券',
      form_name: '例) ご予約フォーム',
      form_tag: '例) 回答済',
      form_opts: '選択式のみ・カンマ区切り（例: はじめて,2回目以上,その他）',
      tag_visited: '例) 来店済',
    },
  },
  seitai: {
    name: '整体・整骨院・鍼灸',
    ex: {
      ai_text: '例) 岡山市の整体院「◯◯整体院」です。腰痛・肩こり・産後の骨盤矯正が得意で、営業時間は平日9時〜19時…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）今週末まで。初回の方向けに、肩こり集中ケアのご案内です。ご予約はこちら→ …',
      birthday_text: '例) お誕生日おめでとうございます\nいつもご来院ありがとうございます。\nお誕生日の月に、施術の特典をご用意しています。\nぜひこの機会にご来院ください',
      card_name: '例) ◯◯整体院ポイントカード',
      card_reward: '例) 次回の施術で特典をプレゼント。スタッフへお声がけください。',
      ticket_name: '例) 整体 5回券',
      form_name: '例) 初回問診票',
      form_tag: '例) 問診済',
      form_opts: '選択式のみ・カンマ区切り（例: 肩こり,腰痛,その他）',
      tag_visited: '例) 来院済',
    },
  },
  beauty: {
    name: '美容室・エステ・美容鍼・ネイル',
    ex: {
      ai_text: '例) 岡山市の美容室「◯◯」です。カット・カラー・ヘッドスパが人気で、営業時間は10時〜19時、定休日は月曜…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）今月の空き状況のお知らせです。週末はまだご予約いただけます。ご予約はこちら→ …',
      card_reward: '例) 次回のご来店でトリートメントをプレゼント。スタッフへお声がけください。',
      ticket_name: '例) フェイシャル 5回券',
      form_name: '例) 初回カウンセリングシート',
      form_tag: '例) カウンセリング済',
      form_opts: '選択式のみ・カンマ区切り（例: カット,カラー,その他）',
    },
  },
  fitness: {
    name: 'ジム・ピラティス・ヨガ・教室',
    ex: {
      ai_text: '例) 岡山市のピラティススタジオ「◯◯」です。少人数のグループレッスンとマンツーマンがあり、営業時間は9時〜21時…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）来月のレッスンの予定が出ました。体験レッスンも受け付けています。ご予約はこちら→ …',
      card_reward: '例) 次回のレッスンで特典をプレゼント。スタッフへお声がけください。',
      ticket_name: '例) レッスン 5回券',
      form_name: '例) 体験レッスンの申し込み',
      form_tag: '例) 体験申込',
      form_opts: '選択式のみ・カンマ区切り（例: はじめて,経験あり,その他）',
      tag_visited: '例) 体験済',
    },
  },
  food: {
    name: '飲食店・カフェ・テイクアウト',
    ex: {
      ai_text: '例) 岡山市のカフェ「◯◯」です。手作りのケーキとランチが人気で、営業時間は11時〜18時、定休日は水曜…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）今月の季節のメニューが始まりました。ご予約・お取り置きはこちら→ …',
      card_reward: '例) 次回のご来店でドリンク1杯をプレゼント。スタッフへお声がけください。',
      ticket_name: '例) コーヒー 10回券',
      form_name: '例) ご予約・お取り置きフォーム',
      form_tag: '例) 予約済',
      form_opts: '選択式のみ・カンマ区切り（例: 店内,テイクアウト,その他）',
    },
  },
  nightlife: {
    name: 'バー・ラウンジ・ショーのお店',
    ex: {
      ai_text: '例) 高知市のラウンジ「◯◯」です。ショーを見ながらお酒を楽しめるお店で、営業時間は20時〜翌1時、定休日は日曜…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）今週の出演ダンサーのお知らせです。ご予約は下のメニューの「予約する」からどうぞ。',
      birthday_text: '例) お誕生日おめでとうございます\nいつもご来店ありがとうございます。\nお誕生日の月のご来店を、スタッフ一同お待ちしております。',
      card_reward: '例) 次回のご来店で特典をプレゼント。スタッフへお声がけください。',
      ticket_name: '例) 飲み放題 5回券',
      form_name: '例) ご予約フォーム',
      form_tag: '例) 予約済',
      form_opts: '選択式のみ・カンマ区切り（例: はじめて,2回目以上,その他）',
    },
  },
  retail: {
    name: '小売・物販・花屋・雑貨',
    ex: {
      ai_text: '例) 岡山市の花屋「◯◯」です。ドライフラワーとギフトが人気で、営業時間は10時〜18時、定休日は火曜…（商品・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）新しい商品が入りました。お取り置きやご注文はこちら→ …',
      card_reward: '例) 次回のお買い物で特典をプレゼント。スタッフへお声がけください。',
      ticket_name: '例) ワークショップ 3回券',
      form_name: '例) ご注文・お取り置きフォーム',
      form_tag: '例) 注文済',
      form_opts: '選択式のみ・カンマ区切り（例: 自宅用,贈り物,その他）',
      tag_visited: '例) 購入済',
    },
  },
  auto: {
    name: '車・整備・修理',
    ex: {
      ai_text: '例) 岡山市の整備工場「◯◯」です。車検・オイル交換・板金を行っていて、営業時間は9時〜18時、定休日は日曜…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）',
      broadcast_text: '例）冬タイヤへの交換のご予約を受け付けています。ご予約はこちら→ …',
      card_reward: '例) 次回のオイル交換で特典をプレゼント。スタッフへお声がけください。',
      ticket_name: '例) オイル交換 3回券',
      form_name: '例) 車検・点検のご予約',
      form_tag: '例) 予約済',
      form_opts: '選択式のみ・カンマ区切り（例: 車検,オイル交換,その他）',
      tag_visited: '例) 入庫済',
    },
  },
};

// 業種を選んでいないお店に出す文。この仕組みを入れる前の例文をそのまま残している（既存のお店の画面を変えないため）。
const LEGACY = {
  "ai_text": "例) 岡山市の整体院「◯◯整体院」です。腰痛・肩こり・産後の骨盤矯正が得意で、営業時間は平日9時〜19時…（メニュー・料金・住所・電話番号など、書けるだけ書くほど精度が上がります）",
  "broadcast_text": "例）今週末まで！初回オフ＆肩こり集中ケアのご案内です。ご予約はこちら→ …",
  "birthday_text": "例) お誕生日おめでとうございます\nいつもご愛顧ありがとうございます！\n本日はお誕生日特典として施術1,000円OFFクーポンをプレゼントします\nぜひこの機会にご来店ください",
  "card_name": "例) Moveactポイントカード",
  "card_reward": "例) 次回施術1,000円OFFクーポンをプレゼント！スタッフへお声がけください。",
  "ticket_name": "例) 整体 5回券",
  "form_name": "例) 初回問診票",
  "form_tag": "例) 問診済",
  "tag_visited": "例) 来院済",
  "form_opts": "選択式のみ・カンマ区切り（例: 肩こり,腰痛,その他）"
};

/** 空（未設定）は '' のまま。知らない値は 'other'。 */
function normalize(key) {
  if (key === null || key === undefined || key === '') return '';
  return Object.prototype.hasOwnProperty.call(INDUSTRIES, key) ? key : 'other';
}

/** 設定画面の選択肢（other は最後） */
function listIndustries() {
  const keys = Object.keys(INDUSTRIES).filter((k) => k !== 'other').concat('other');
  return keys.map((k) => ({ key: k, name: INDUSTRIES[k].name }));
}

/** その業種の例文一式。未設定は今までの文（LEGACY）。その業種に無いキーは 'other' の文で埋める。 */
function examplesFor(key) {
  const n = normalize(key);
  if (!n) return Object.assign({}, LEGACY);
  const base = INDUSTRIES.other.ex;
  const own = INDUSTRIES[n].ex;
  const out = {};
  for (const k of KEYS) out[k] = own[k] || base[k];
  return out;
}

module.exports = { KEYS, INDUSTRIES, LEGACY, normalize, listIndustries, examplesFor };
