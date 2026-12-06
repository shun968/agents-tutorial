export function LoginPage(props: { message?: string; onLogin: () => void }) {
  return (
    <main className="center">
      <div className="card narrow">
        <h1>file-checker</h1>
        <p>PDF と PNG のファイルを添付して、検証を指示できます。招待された方だけが使えます。</p>
        {props.message && (
          <p role="alert" className="error">
            {props.message}
          </p>
        )}
        <button type="button" className="primary" onClick={props.onLogin}>
          Google でログイン
        </button>
      </div>
    </main>
  );
}
