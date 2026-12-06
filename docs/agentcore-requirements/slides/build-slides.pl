#!/usr/bin/env perl
# 発表用スライド(PDF)を生成する。依存は perl 本体と Compress::Zlib だけ。
#   perl docs/agentcore-requirements/slides/build-slides.pl
# 日本語フォントは埋め込まず、閲覧側の日本語フォントで表示される(Adobe-Japan1 の CID フォント指定)。
# 英数字は Helvetica。図は ../diagrams の PNG(8bit RGB、非インターレース)をそのまま取り込む。
use strict; use warnings; use utf8;
use Compress::Zlib ();
use Encode ();
use File::Basename qw(dirname);
use File::Spec;
binmode(STDERR, ":utf8");

my $DIR = File::Spec->rel2abs(dirname(__FILE__));
my $OUT = "$DIR/agentcore-requirements.pdf";
my ($PW, $PH) = (960, 540);
my $MX = 40;                      # 左右の余白
my $BOTTOM = 34;                  # 本文の下限(これより下はフッター)

my @NAVY = (0.10, 0.17, 0.32); my @ACC = (0.91, 0.45, 0.10); my @TEXT = (0.13, 0.13, 0.15);
my @GRAY = (0.45, 0.47, 0.50); my @LIGHT = (0.94, 0.95, 0.97); my @LINE = (0.80, 0.82, 0.86);
my @WHITE = (1, 1, 1); my @WARN = (1.0, 0.95, 0.88);

# ---- Helvetica の文字幅(groff の devps から読む。無ければ概算値) ----
my (%HW, %HBW);
sub load_metrics {
  my ($file, $h) = @_;
  open(my $f, '<', $file) or return;
  my $in = 0;
  while (<$f>) {
    chomp;
    if (/^charset/) { $in = 1; next }
    next unless $in;
    my @c = split /\t/;
    next unless @c >= 4 && $c[1] =~ /^(\d+)/;
    my $w = $1; my $code = $c[3];
    $h->{$code} //= $w if $code =~ /^\d+$/ && $code >= 33 && $code <= 126;
  }
}
load_metrics('/usr/share/groff/current/font/devps/HR', \%HW);
load_metrics('/usr/share/groff/current/font/devps/HB', \%HBW);
sub cw {            # 1 文字の幅(1/1000 em)
  my ($ch, $bold) = @_;
  my $o = ord($ch);
  return 1000 if $o > 126;
  return 278 if $o == 32;
  return ($bold ? $HBW{$o} : $HW{$o}) // ($bold ? 611 : 556);
}
sub tw { my ($s, $size, $bold) = @_; my $w = 0; $w += cw($_, $bold) for split //, $s; return $w * $size / 1000 }

# ---- 折り返し ----
my %NO_START = map { $_ => 1 } split //, '、。,.)」』:;!?・ー';
my %NO_END   = map { $_ => 1 } split //, '(「『';
sub wrap {
  my ($s, $size, $maxw, $bold) = @_;
  my @out;
  for my $para (split /\n/, $s, -1) {
    my @tok = $para =~ /([\x21-\x7e]+|\x20+|[^\x20-\x7e])/g;
    my ($line, $w) = ('', 0);
    for (my $i = 0; $i < @tok; $i++) {
      my $t = $tok[$i];
      my $twd = tw($t, $size, $bold);
      if ($line ne '' && $w + $twd > $maxw && !$NO_START{substr($t, 0, 1)} && $t !~ /^\x20/) {
        my $carry = '';
        if ($line =~ s/([(「『])$//) { $carry = $1 }
        $line =~ s/\x20+$//;
        push @out, $line;
        $line = $carry; $w = tw($line, $size, $bold);
      }
      next if $line eq '' && $t =~ /^\x20/;
      $line .= $t; $w += $twd;
    }
    push @out, $line;
  }
  return @out;
}

# ---- 描画 ----
my @pages; my $c = ''; my %img; my @imgorder;
sub rgb { sprintf('%.3f %.3f %.3f', @_) }
sub rect { my ($x, $y, $w, $h, $col) = @_; $c .= sprintf("%s rg %.2f %.2f %.2f %.2f re f\n", rgb(@$col), $x, $y, $w, $h) }
sub hline { my ($x1, $y, $x2, $col, $lw) = @_; $c .= sprintf("%s RG %.2f w %.2f %.2f m %.2f %.2f l S\n", rgb(@$col), $lw // 0.6, $x1, $y, $x2, $y) }
sub box { my ($x, $y, $w, $h, $col, $lw) = @_; $c .= sprintf("%s RG %.2f w %.2f %.2f %.2f %.2f re S\n", rgb(@$col), $lw // 0.6, $x, $y, $w, $h) }
sub dot { my ($x, $y, $r, $col) = @_; my $k = 0.5523 * $r;
  $c .= sprintf("%s rg %.2f %.2f m %.2f %.2f %.2f %.2f %.2f %.2f c %.2f %.2f %.2f %.2f %.2f %.2f c %.2f %.2f %.2f %.2f %.2f %.2f c %.2f %.2f %.2f %.2f %.2f %.2f c f\n",
    rgb(@$col), $x + $r, $y, $x + $r, $y + $k, $x + $k, $y + $r, $x, $y + $r, $x - $k, $y + $r, $x - $r, $y + $k, $x - $r, $y,
    $x - $r, $y - $k, $x - $k, $y - $r, $x, $y - $r, $x + $k, $y - $r, $x + $r, $y - $k, $x + $r, $y) }
sub text {          # 1 行を描く。$y はベースライン
  my ($x, $y, $size, $s, %o) = @_;
  my $col = $o{color} // \@TEXT; my $bold = $o{bold};
  $x -= tw($s, $size, $bold) if $o{align} && $o{align} eq 'right';
  $x -= tw($s, $size, $bold) / 2 if $o{align} && $o{align} eq 'center';
  $c .= sprintf("BT %s rg %s RG %.2f %.2f Td\n", rgb(@$col), rgb(@$col), $x, $y);
  for my $run ($s =~ /([\x20-\x7e]+|[^\x20-\x7e]+)/g) {
    if ($run =~ /^[\x20-\x7e]/) {
      (my $e = $run) =~ s/([\\()])/\\$1/g;
      $c .= sprintf("0 Tr /%s %.2f Tf (%s) Tj\n", $bold ? 'F3' : 'F2', $size, $e);
    } else {
      my $hex = uc unpack('H*', Encode::encode('UTF-16BE', $run));
      $c .= $bold ? sprintf("2 Tr %.3f w ", $size * 0.028) : "0 Tr ";
      $c .= sprintf("/F1 %.2f Tf <%s> Tj\n", $size, $hex);
    }
  }
  $c .= "ET\n";
}
sub para {          # 折り返して描く。次の行の上端 y を返す。$y は上端
  my ($x, $y, $w, $size, $s, %o) = @_;
  my $lh = $size * ($o{lead} // 1.42);
  for my $l (wrap($s, $size, $w, $o{bold})) { $y -= $lh; text($x, $y + $lh * 0.24, $size, $l, %o) }
  return $y;
}
sub para_h { my ($w, $size, $s, $bold, $lead) = @_; return scalar(wrap($s, $size, $w, $bold)) * $size * ($lead // 1.42) }
sub bullets {
  my ($x, $y, $w, $size, $items, %o) = @_;
  for my $it (@$items) {
    my ($s, $sub) = ref $it ? @$it : ($it, undef);
    dot($x + 4, $y - $size * 0.72, $size * 0.17, \@ACC);
    $y = para($x + 16, $y, $w - 16, $size, $s, %o);
    if ($sub) { for my $ss (@$sub) { hline($x + 20, $y - $size * 0.58, $x + 27, \@GRAY, 0.9); $y = para($x + 33, $y, $w - 33, $size * 0.88, $ss, color => \@GRAY) } }
    $y -= $o{gap} // $size * 0.42;
  }
  return $y;
}
sub table {
  my ($x, $y, $cols, $rows, %o) = @_;
  my $size = $o{size} // 12; my $pad = $o{pad} // 7; my $tw = 0; $tw += $_ for @$cols;
  for my $r (0 .. $#$rows) {
    my $head = $r == 0; my $h = 0;
    for my $i (0 .. $#$cols) {
      my $bold = $head || ($i == 0 && $o{bold1});
      my $ch = para_h($cols->[$i] - 2 * $pad, $size, $rows->[$r][$i] // '', $bold, 1.36);
      $h = $ch if $ch > $h;
    }
    $h += 2 * $pad - 2;
    rect($x, $y - $h, $tw, $h, $head ? \@NAVY : ($r % 2 ? \@WHITE : \@LIGHT));
    my $cx = $x;
    for my $i (0 .. $#$cols) {
      my $bold = $head || ($i == 0 && $o{bold1});
      para($cx + $pad, $y - $pad + 2, $cols->[$i] - 2 * $pad, $size, $rows->[$r][$i] // '', bold => $bold, lead => 1.36,
           color => $head ? \@WHITE : \@TEXT);
      $cx += $cols->[$i];
    }
    $y -= $h;
    hline($x, $y, $x + $tw, \@LINE, 0.5);
  }
  return $y;
}
sub callout {
  my ($x, $y, $w, $label, $s, %o) = @_;
  my $size = $o{size} // 13; my $pad = 10;
  my $h = para_h($w - 2 * $pad - 6, $size, $s) + 2 * $pad + ($label ? $size * 1.5 : 0);
  rect($x, $y - $h, $w, $h, $o{bg} // \@WARN); rect($x, $y - $h, 5, $h, \@ACC);
  my $ty = $y - $pad;
  if ($label) { $ty = para($x + $pad + 6, $ty, $w - 2 * $pad - 6, $size, $label, bold => 1, color => \@NAVY); $ty -= 2 }
  para($x + $pad + 6, $ty, $w - 2 * $pad - 6, $size, $s);
  return $y - $h;
}
sub image {
  my ($name, $x, $ytop, $w) = @_;
  unless ($img{$name}) {
    open(my $f, '<:raw', "$DIR/../diagrams/$name") or die "$name: $!";
    local $/; my $d = <$f>;
    die "$name: not PNG" unless substr($d, 0, 8) eq "\x89PNG\r\n\x1a\n";
    my ($pos, $idat, $iw, $ih) = (8, '');
    while ($pos < length $d) {
      my ($len, $type) = unpack('N a4', substr($d, $pos, 8));
      my $body = substr($d, $pos + 8, $len);
      if ($type eq 'IHDR') { my ($bd, $ct, $cm, $fm, $il); ($iw, $ih, $bd, $ct, $cm, $fm, $il) = unpack('N N C C C C C', $body);
        die "$name: 8bit RGB 非インターレースの PNG だけに対応" unless $bd == 8 && $ct == 2 && $il == 0 }
      $idat .= $body if $type eq 'IDAT';
      $pos += 12 + $len;
    }
    $img{$name} = { w => $iw, h => $ih, data => $idat, id => 'Im' . (scalar(@imgorder) + 1) };
    push @imgorder, $name;
  }
  my $im = $img{$name}; my $h = $w * $im->{h} / $im->{w};
  $c .= sprintf("q %.2f 0 0 %.2f %.2f %.2f cm /%s Do Q\n", $w, $h, $x, $ytop - $h, $im->{id});
  box($x, $ytop - $h, $w, $h, \@LINE, 0.5);
  return $ytop - $h;
}

my $DECK = 'AI エージェントの構成について、顧客と合意すること';
sub slide {
  my ($title, $body) = @_;
  $c = '';
  rect(0, 0, $PW, $PH, \@WHITE);
  rect(0, $PH - 6, $PW, 6, \@NAVY);
  text($MX, $PH - 52, 25, $title, bold => 1, color => \@NAVY);
  hline($MX, $PH - 68, $PW - $MX, \@ACC, 1.6);
  die "タイトルが長すぎる: $title" if tw($title, 25, 1) > $PW - 2 * $MX;
  my $y = $body->($PH - 86);
  die sprintf("本文がはみ出した(y=%.0f): %s", $y, $title) if defined $y && $y < $BOTTOM;
  my $n = @pages + 1;
  text($MX, 16, 9, $DECK, color => \@GRAY);
  text($PW - $MX, 16, 9, "$n", color => \@GRAY, align => 'right');
  push @pages, $c;
  printf STDERR "slide %2d  残り %4.0f pt  %s\n", $n, ($y // $BOTTOM) - $BOTTOM, $title;
}

# ============================== スライド ==============================
my $W = $PW - 2 * $MX;

# 1. 表紙
$c = '';
rect(0, 0, $PW, $PH, \@NAVY); rect(0, 0, $PW, 10, \@ACC);
text($MX + 20, 330, 34, 'AI エージェントの構成について', bold => 1, color => \@WHITE);
text($MX + 20, 282, 34, '顧客と合意すること', bold => 1, color => \@WHITE);
text($MX + 20, 232, 18, 'Amazon Bedrock AgentCore で動く AI エージェントを、SaaS として提供する場合', color => [0.85, 0.88, 0.94]);
hline($MX + 20, 204, $MX + 140, \@ACC, 3);
text($MX + 20, 172, 13, '2026-12-05   発表 10 分(質疑を含む)', color => [0.75, 0.79, 0.87]);
text($MX + 20, 150, 11, '根拠は AWS 公式ドキュメント。実機では確認していない。詳細は README を参照', color => [0.75, 0.79, 0.87]);
push @pages, $c;
print STDERR "slide  1  表紙\n";

# 2. 顧客がよく気にすること
slide('顧客がよく気にする 4 つのこと', sub {
  my $y = shift;
  $y = para($MX, $y, $W, 13.5, '何を、誰から守るのかを分けて確かめ、範囲を決めて合意する。');
  $y -= 8;
  $y = table($MX, $y, [200, 360, 320], [
    ['顧客が気にすること', '分けて確かめること', '顧客と合意すること'],
    ['機密情報が外部に漏れないか', '「外部」が誰を指すか。モデル提供者、他の顧客、国外や東京以外のリージョン、エージェントの通信先', '守る対象の情報と、相手ごとの対策。処理場所の範囲'],
    ['学習に使われないか', 'Amazon Bedrock の側の話である。顧客のデータをモデル提供者に渡さず、基盤モデルの学習に使わない、と AWS の公式ページにある', '根拠として示す AWS の文書'],
    ['エージェントの成果物が外部に流出しないか', '成果物の保存先(Memory、ログ、ファイル)。ツールによる外部への送信。Browser と Code Interpreter の通信先', '成果物の保存先と保持期間。エージェントに許す外部への送信。人の承認が要る操作'],
    ['社内のどこまで共有されるか', '顧客の中にも、利用者、部門、全社の単位がある。記憶、成果物、ログを、どの単位で分けるか', '共有する単位。管理者が見られる範囲'],
  ], size => 12.5, bold1 => 1);
  return $y;
});

# 3. 全体構成
slide('対象: AgentCore で動くエージェントの全体構成', sub {
  my $y = shift;
  $y = image('agentcore-overview.png', $MX, $y, $W);
  $y -= 8;
  $y = para($MX, $y, $W, 12, '東京リージョンの AgentCore Runtime にエージェントを置き、Bedrock のモデルを呼ぶ。この発表は AI エージェントに関わる部分に限る(画面、バックアップ、DB の可用性などは扱わない)。', color => \@GRAY);
  return $y;
});

# 2. 全体像
slide('合意の内容は、5 つの観点で決まる', sub {
  my $y = shift;
  my @ans = (['構成で実現する', '設定やリソースの分け方を決めて、合意する'],
             ['条件を付けて実現する', '機能の制限、代替の手段、専用のアカウントを条件として合意する'],
             ['実現しないと合意する', '仕様や提供状況による制限を伝え、別の方法を合意する']);
  my $bw = ($W - 24) / 3; my $bh = 74;
  for my $i (0 .. 2) {
    my $x = $MX + $i * ($bw + 12);
    rect($x, $y - $bh, $bw, $bh, \@LIGHT); rect($x, $y - 5, $bw, 5, $i == 2 ? \@GRAY : ($i == 1 ? \@ACC : \@NAVY));
    text($x + 12, $y - 30, 16, $ans[$i][0], bold => 1, color => \@NAVY);
    para($x + 12, $y - 38, $bw - 24, 11.5, $ans[$i][1], color => \@GRAY);
  }
  $y -= $bh + 16;
  $y = table($MX, $y, [44, 250, 586], [
    ['', '観点', '合意の前に確かめること'],
    ['1', '設定を持つ単位', 'その設定は、リソースごとに持つか。アカウント × リージョンで 1 つか'],
    ['2', '変えられない仕様', '上限や方式が固定されていないか。引き上げを申請できるか'],
    ['3', 'サービスが内部で行う処理', '自分で制御できるか。あとから証明できるか'],
    ['4', 'AWS 側の提供状況', 'そのリージョン、モデル、基準に、AWS が対応しているか'],
    ['5', '費用', '固定費が顧客の数だけ増えないか。料金に載せられるか'],
  ], size => 13.5, bold1 => 1);
  $y -= 10;
  $y = para($MX, $y, $W, 12, '決まった「標準の構成」があるわけではない。項目ごとにこの 5 つを確かめて、顧客と合意する内容を決める。', color => \@GRAY);
  return $y;
});

# 観点 1 (リソースごと / アカウント単位)
slide('観点 1: 設定を持つ単位 ― リソースごとか、アカウント単位か', sub {
  my $y = shift;
  $y = para($MX, $y, $W, 13, 'リソースごとの設定は、同じアカウントのまま顧客ごとに変えられる。アカウント × リージョンで 1 つの設定は、アカウントを分けないと顧客別にできない。');
  $y -= 6;
  $y = table($MX, $y, [120, 350, 410], [
    ['単位', '設定を持つもの', '顧客と合意すること'],
    ['リソースごと', 'Runtime: ログの出力先、ネットワーク(公開か VPC か)、受信認証の方式', 'ログの保管場所と、閲覧できる人。エージェントの接続先。利用者の認証方法'],
    ['リソースごと', 'Memory: 短期記憶の保持期間、長期記憶を使うか、暗号鍵', '会話を残す期間。契約が終わったときの消去の方法'],
    ['リソースごと', 'Gateway: 呼べるツール、ログの出力先、暗号鍵', 'エージェントに任せる操作の範囲。人の承認が要る操作'],
    ['アカウント単位', 'Bedrock のモデル呼び出しログ(設定は 1 つ)', 'プロンプトと応答の全文を記録するか。保管場所を他社と分けるか'],
    ['アカウント単位', 'Gateway、Identity などのスパンと、メトリクス', '提供側の運用者が、閲覧できる範囲'],
    ['アカウント単位', 'クォータ(同時セッション数、モデルのスループット)と SCP', '他社の負荷の影響を、どこまで許容するか。処理場所の制限を、設定で強制するか'],
  ], size => 12, bold1 => 1, pad => 6);
  $y -= 10;
  $y = callout($MX, $y, $W, undef, '「分かれていること」で足りるのか、「保証や強制」まで要るのかを合意する。後者なら専用のアカウントになり、料金も分けて合意する。', size => 12.5);
  return $y;
});

# 6. 制御の範囲
slide('制御の範囲: 顧客の中で、どこまで分けるかを合意する', sub {
  my $y = shift;
  $y = para($MX, $y, $W, 13.5, '「顧客」は 1 つの単位ではない。企業の中に部門と利用者があり、記憶、成果物、ログを共有する範囲を、単位ごとに決める。');
  $y -= 8;
  $y = table($MX, $y, [150, 390, 340], [
    ['単位', 'AgentCore で分ける仕組み', '顧客と合意すること'],
    ['顧客(企業)', 'リソースごと、またはアカウントごとに分ける(観点 1)', '他社と分ける範囲'],
    ['部門、グループ', '専用の単位は確認できなかった。Memory の名前空間の設計、JWT のカスタムクレーム、ツール側の権限で分ける', '記憶や成果物を、部門で共有するか。部門をまたいで見えてよい情報'],
    ['利用者', 'Memory の名前空間(actorId)。Token Vault は利用者 ID と組で保存。連携先を本人の権限で呼ぶ(3LO)', '利用者ごとに、見えるデータと操作が違うか。管理者が、利用者の会話を見られるか'],
    ['セッション', '1 セッションに 1 つの microVM。終了時に破棄される。V2 では、作成した利用者に固定される', 'セッションをまたいで残す情報'],
  ], size => 12.5, bold1 => 1);
  $y -= 12;
  $y = callout($MX, $y, $W, '分ける仕組みがあっても、強制されるとは限らない', "SigV4 方式では、AgentCore は利用者 ID を検証しない。正しさは、自社のバックエンドが保証する。\nMemory の名前空間を IAM の条件で強制できるかは、確認できていない。\nエージェントの実行ロールで一律に読める構成では、利用者の権限を超えて読める。権限はツール側で判定する。", size => 12.5);
  return $y;
});

# 観点 2 と 4
slide('観点 2・4: 変えられない仕様と、AWS 側の提供状況', sub {
  my $y = shift;
  $y = para($MX, $y, $W, 13, 'どちらも、提供側では変えられない。制限を伝えたうえで、それを前提にした内容を合意する。');
  $y -= 6;
  $y = table($MX, $y, [56, 404, 420], [
    ['観点', '仕様、または現状', '顧客と合意すること'],
    ['2', '同期リクエストのタイムアウトは 15 分、ペイロードは 100 MB。どちらも変更不可', '15 分を超える処理は非同期にすること。大きなデータの渡し方'],
    ['2', '受信認証(IAM SigV4 か JWT)は、1 つの Runtime でどちらか一方', '認証の方式。あとから変えにくいため、作成の前に決める'],
    ['2', '推論プロファイルは、プロビジョンドスループットに非対応', '性能の確保と、処理場所の範囲の、どちらを優先するか'],
    ['4', 'ISMAP と PCI は、内部評価による整合のみ。第三者監査は完了していない', '準拠が必要な基準と、その根拠。対象の範囲'],
    ['4', 'モデルと推論方式の組み合わせは、リージョンごとに違い、変わる。モデルには提供終了がある', 'モデルと処理場所が両立しないとき、どちらを優先するか。モデルを切り替えるときの手続き'],
  ], size => 12, bold1 => 1, pad => 6);
  $y -= 10;
  $y = bullets($MX, $y, $W, 12.5, [
    '同時セッション数(東京は既定 2,500)などは、申請で引き上げられる。同時利用者数の見込みを合意し、申請の期間を計画に入れる',
    '提供状況は変わる。設計の前に AWS へ確認し、確認した日付を合意の記録に残す',
  ], gap => 4);
  return $y;
});

# 7. 観点 3
slide('観点 3: サービスが内部で行う処理 ― 使う機能を合意する', sub {
  my $y = shift;
  my $iw = 610;
  my $yi = image('agentcore-inference-routing.png', $MX, $y, $iw);
  my $x2 = $MX + $iw + 20; my $w2 = $PW - $MX - $x2;
  my $y2 = para($x2, $y, $w2, 12, '処理場所の範囲を合意し、方式を決める。', bold => 1, color => \@NAVY);
  $y2 = table($x2, $y2 - 4, [78, $w2 - 78], [
    ['合意', '方式'],
    ['制約なし', 'Global'],
    ['国内', '地域プロファイル(jp.)。東京と大阪'],
    ['東京のみ', 'In-Region。モデルが限られる'],
  ], size => 11.5, bold1 => 1, pad => 6);
  $y = ($yi < $y2 ? $yi : $y2) - 12;
  $y = callout($MX, $y, $W, 'AgentCore 自身が行う推論は、方式を選べない', 'Memory の長期記憶の抽出と Evaluations は東京と大阪、Policy の作成支援はアジアパシフィックの複数リージョンで行われる。処理されたリージョンはログに記録されない。処理場所の証明まで要るかを確かめ、これらの機能を使うかどうかを、処理場所と一緒に合意する。', size => 12.5);
  return $y;
});

# 9. 観点 5
slide('観点 5: 費用 ― 原価が増える項目は、料金と一緒に合意する', sub {
  my $y = shift;
  $y = para($MX, $y, $W, 13.5, '原価は、エージェントの従量課金(モデル、Runtime)だけではない。合意する構成によって、どの種類の原価が増えるかを確かめる。');
  $y -= 8;
  $y = table($MX, $y, [170, 350, 360], [
    ['原価の種類', '原価を増やす項目の例', '顧客と合意すること'],
    ['共有の固定費', '(構成によらず発生する。NAT ゲートウェイ、VPC エンドポイント、監視など)', '基本料金'],
    ['顧客ごとの固定費', '専用のアカウント、専用のネットワーク、顧客ごとの KMS 鍵', 'オプション料金、または上位のプラン'],
    ['依頼に比例する従量費', '全文のログ記録、ツールの追加、高価なモデルの指定', '利用枠、超過分の単価、超過したときの動作(通知、制限、停止)'],
    ['蓄積に比例する費用', '長い保持期間、長期記憶、ログの長期保管', '保管量の上限、保持期間、解約後のデータの保管期間'],
  ], size => 12.5, bold1 => 1);
  $y -= 12;
  $y = bullets($MX, $y, $W, 13, [
    'アカウントを分けると、固定費を共有できない。固定費を共有したいなら、同じアカウントに置くしかない',
    '共有するリソースの料金は、AWS の請求では顧客別に分けられない。コスト配分タグはリソース単位にしか効かない',
    'ツールを何回呼ぶかはモデルが決める。従量費は依頼ごとにばらつくので、利用の上限も一緒に合意する',
  ], gap => 4);
  return $y;
});

# 11. まとめ
slide('まとめ: 合意の前に、この順に確かめる', sub {
  my $y = shift;
  my $wl = 540; my $xr = $MX + $wl + 24; my $wr = $PW - $MX - $xr;
  my @steps = (
    ['AWS が対応しているか(観点 4)', '対応していなければ、対象の範囲から合意し直す'],
    ['仕様で固定されていないか(観点 2)', '固定なら、制限を前提にした別の方法を合意する'],
    ['設定をどの単位で持つか(観点 1)', 'アカウント単位なら、分けるかどうかを合意する'],
    ['内部の処理を制御、証明できるか(観点 3)', 'できなければ、その機能を使うかどうかを合意する'],
    ['増える費用を料金に載せられるか(観点 5)', '構成と料金を、一緒に合意する'],
  );
  my $yl = $y; my $n = 1;
  for my $s (@steps) {
    my $h = 50;
    rect($MX, $yl - $h, $wl, $h, \@LIGHT); rect($MX, $yl - $h, 38, $h, \@NAVY);
    text($MX + 19, $yl - $h / 2 - 7, 20, "$n", bold => 1, color => \@WHITE, align => 'center');
    text($MX + 50, $yl - 21, 14, $s->[0], bold => 1, color => \@NAVY);
    text($MX + 50, $yl - 40, 11.5, $s->[1]);
    die "まとめの行が長すぎる: $s->[1]" if tw($s->[1], 11.5) > $wl - 58 || tw($s->[0], 14, 1) > $wl - 58;
    $yl -= $h + 8; $n++;
  }
  my $yr = callout($xr, $y, $wr, 'この資料の限界', "実機では確認していない。\n費用の部分は、検索結果の要約による。\n数値と対応状況は変わる。設計時に再確認する。", size => 12.5);
  $yr -= 12;
  $yr = callout($xr, $yr, $wr, '確認できていないこと(抜粋)', "顧客ごとに Runtime を作ったときの、待機中の費用。\nサービスが作るロググループに、保持期間と暗号鍵を個別に設定できるか。\nAgentCore 自身が、顧客のデータをサービスの改善に使うか。", size => 12.5, bg => \@LIGHT);
  return $yl < $yr ? $yl : $yr;
});

# 補足 (質疑用)
slide('補足: ソフトを顧客の PC にインストールさせる場合', sub {
  my $y = shift;
  $y = para($MX, $y, $W, 13, 'エージェントを動かす場所は、AWS 上と PC 上の、どちらもありうる。どちらでも、モデルに読ませる内容は Bedrock へ送られる。');
  $y -= 6;
  $y = table($MX, $y, [150, 365, 365], [
    ['', 'A. クラウド実行(AgentCore Runtime)', 'B. ローカル実行(顧客の PC)'],
    ['PC に入れるもの', '画面と、AWS を呼ぶクライアント', 'エージェント本体。PC から Bedrock のモデルを呼ぶ'],
    ['入力ファイル', 'PC から AWS へ送り、提供側のアカウントの中で処理する', 'PC に置いたまま読む。提供側の AWS には保存しない'],
    ['生成したファイル', 'AWS 上で作り、PC へ返す', 'PC 上に直接作る'],
    ['隔離と権限', '1 セッションに 1 つの microVM', '隔離がない。許す操作の範囲を決める'],
    ['ログ、利用量、更新', '提供側で一元的に管理できる', 'ログは PC 側に出る。更新のたびに配布が要る'],
    ['AWS の認証情報', 'PC には渡さない構成にできる', '利用者ごとに一時的な認証情報を渡す。キーの埋め込みは不可'],
  ], size => 12, bold1 => 1, pad => 6);
  $y -= 10;
  $y = callout($MX, $y, $W, '顧客と合意すること', "入力ファイルを提供側の AWS へ送ってよいか。送ったファイルと生成したファイルを AWS 上に残す期間。\n送ってよいなら A を選ぶ。預けられない顧客には B を選び、PC 上でエージェントに許す操作の範囲を合意する。", size => 12.5);
  return $y;
});

# ============================== PDF の書き出し ==============================
my @obj;                                   # 1 始まり
sub add { push @obj, $_[0]; return scalar @obj }
sub stream { my ($dict, $data) = @_; return "<< $dict /Length " . length($data) . " >>\nstream\n$data\nendstream" }
my $catalog = add(''); my $pagesid = add('');
my $desc = add('<< /Type /FontDescriptor /FontName /HeiseiKakuGo-W5 /Flags 4 /FontBBox [-92 -250 1010 922] /ItalicAngle 0 /Ascent 752 /Descent -221 /CapHeight 737 /StemV 114 >>');
my $cid = add("<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiKakuGo-W5 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor $desc 0 R /DW 1000 >>");
my $f1 = add("<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiKakuGo-W5 /Encoding /UniJIS-UCS2-H /DescendantFonts [$cid 0 R] >>");
my $f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
my $f3 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
my $xo = '';
for my $name (@imgorder) {
  my $im = $img{$name};
  my $id = add(stream("/Type /XObject /Subtype /Image /Width $im->{w} /Height $im->{h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns $im->{w} >>", $im->{data}));
  $xo .= "/$im->{id} $id 0 R ";
}
my $res = add("<< /Font << /F1 $f1 0 R /F2 $f2 0 R /F3 $f3 0 R >> /XObject << $xo>> >>");
my @kids;
for my $p (@pages) {
  my $cs = add(stream('/Filter /FlateDecode', Compress::Zlib::compress($p, 9)));
  push @kids, add("<< /Type /Page /Parent $pagesid 0 R /MediaBox [0 0 $PW $PH] /Resources $res 0 R /Contents $cs 0 R >>");
}
$obj[$catalog - 1] = "<< /Type /Catalog /Pages $pagesid 0 R /Lang (ja) >>";
$obj[$pagesid - 1] = "<< /Type /Pages /Count " . scalar(@kids) . " /Kids [" . join(' ', map { "$_ 0 R" } @kids) . "] >>";
my $title_hex = uc unpack('H*', "\xFE\xFF" . Encode::encode('UTF-16BE', $DECK));
my $info = add("<< /Title <$title_hex> /Producer (build-slides.pl) >>");

my $pdf = "%PDF-1.5\n%\xE2\xE3\xCF\xD3\n"; my @off;
for my $i (0 .. $#obj) { $off[$i] = length $pdf; $pdf .= ($i + 1) . " 0 obj\n$obj[$i]\nendobj\n" }
my $xref = length $pdf;
$pdf .= "xref\n0 " . (@obj + 1) . "\n0000000000 65535 f \n" . join('', map { sprintf("%010d 00000 n \n", $_) } @off);
$pdf .= "trailer\n<< /Size " . (@obj + 1) . " /Root $catalog 0 R /Info $info 0 R >>\nstartxref\n$xref\n%%EOF\n";
open(my $o, '>:raw', $OUT) or die $!; print $o $pdf; close $o;
printf STDERR "%s  %d ページ  %d KB\n", $OUT, scalar(@pages), length($pdf) / 1024;
