export function NotInvitedPage(props: { onRelogin: () => void; onLogout: () => void }) {
  return (
    <main className="center">
      <div className="card narrow">
        <h1>まだ招待されていません</h1>
        <p>
          このサービスは、招待された方だけが使えます。ログインはできましたが、利用を許可するグループに入っていません。
        </p>
        <ol>
          <li>管理者に、グループへの追加を依頼してください。</li>
          <li>追加されたら、下のボタンでログインし直してください(追加は、ログインし直すまで反映されません)。</li>
        </ol>
        <div className="actions">
          <button type="button" className="primary" onClick={props.onRelogin}>
            ログインし直す
          </button>
          <button type="button" onClick={props.onLogout}>
            ログアウト
          </button>
        </div>
      </div>
    </main>
  );
}
