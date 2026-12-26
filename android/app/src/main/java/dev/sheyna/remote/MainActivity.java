package dev.sheyna.remote;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedDispatcher;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final String PREFS = "sheyna";
    private static final String KEY_SERVER = "server_url";
    private static final int REQ_AUDIO = 41;
    private static final int REQ_SCAN_SETUP = 42;
    private static final int REQ_SCAN_WEB = 43;

    private SharedPreferences prefs;
    private WebView webView;
    private View setupView;
    private View errorView;
    private EditText serverInput;
    private EditText codeInput;
    private TextView setupStatus;
    private TextView errorMessage;
    private PermissionRequest pendingPermission;
    private boolean pageFailed = false;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.parseColor("#161616"));
        getWindow().setNavigationBarColor(Color.parseColor("#0b0b0b"));
        setContentView(R.layout.activity_main);

        prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        webView = findViewById(R.id.web_view);
        setupView = findViewById(R.id.setup_view);
        errorView = findViewById(R.id.error_view);
        serverInput = findViewById(R.id.server_input);
        codeInput = findViewById(R.id.code_input);
        setupStatus = findViewById(R.id.setup_status);
        errorMessage = findViewById(R.id.error_message);

        Button connect = findViewById(R.id.connect_button);
        Button scan = findViewById(R.id.scan_button);
        Button errorScan = findViewById(R.id.error_scan_button);
        Button retry = findViewById(R.id.retry_button);
        Button changeServer = findViewById(R.id.change_server_button);

        connect.setOnClickListener(v -> connectFromSetup());
        scan.setOnClickListener(v -> startActivityForResult(new Intent(this, ScanActivity.class), REQ_SCAN_SETUP));
        errorScan.setOnClickListener(v -> startActivityForResult(new Intent(this, ScanActivity.class), REQ_SCAN_SETUP));
        retry.setOnClickListener(v -> loadSavedServer());
        changeServer.setOnClickListener(v -> showSetup());
        codeInput.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO || (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER)) {
                connectFromSetup();
                return true;
            }
            return false;
        });

        configureWebView();
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }

        String saved = prefs.getString(KEY_SERVER, "");
        serverInput.setText(saved);
        if (saved == null || saved.isEmpty()) showSetup();
        else loadSavedServer();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView() {
        webView.setBackgroundColor(Color.parseColor("#161616"));
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportZoom(false);
        settings.setTextZoom(100);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, true);
        webView.addJavascriptInterface(new NativeBridge(), "SheynaNative");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
                String savedHost = hostOf(prefs.getString(KEY_SERVER, ""));
                if ((scheme.equals("http") || scheme.equals("https")) && savedHost != null && savedHost.equalsIgnoreCase(uri.getHost())) {
                    return false;
                }
                if (scheme.equals("http") || scheme.equals("https")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {
                        /* no browser available */
                    }
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!pageFailed && isSavedHost(url)) showWeb();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    pageFailed = true;
                    String detail = error.getDescription() == null ? "Network error" : error.getDescription().toString();
                    showError("Could not open " + request.getUrl().getHost() + ".\n" + detail + "\n\nMake sure Tailscale is connected and run `sheyna remote on` on the computer.");
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, android.net.http.SslError error) {
                handler.cancel();
                showError("The server's HTTPS certificate was not accepted. Check that Tailscale is connected and HTTPS certificates are enabled for your tailnet.");
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                handleWebPermission(request);
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (pendingPermission == request) pendingPermission = null;
            }
        });
    }

    private String hostOf(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            return Uri.parse(raw).getHost();
        } catch (Exception err) {
            return null;
        }
    }

    private boolean isSavedHost(String url) {
        String savedHost = hostOf(prefs.getString(KEY_SERVER, ""));
        String host = hostOf(url);
        return savedHost != null && savedHost.equalsIgnoreCase(host);
    }

    private String normalizeServer(String raw) {
        String value = raw.trim();
        if (value.isEmpty()) throw new IllegalArgumentException("Enter the URL printed by `sheyna remote on`.");
        if (!value.startsWith("http://") && !value.startsWith("https://")) value = "https://" + value;
        Uri uri = Uri.parse(value);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        String host = uri.getHost();
        if (!scheme.equals("https") || host == null || host.isEmpty()) {
            throw new IllegalArgumentException("Use the https:// Tailscale URL, for example https://your-pc.tailnet.ts.net");
        }
        int port = uri.getPort();
        return "https://" + host + (port > 0 ? ":" + port : "");
    }

    private void connectFromSetup() {
        try {
            String base = normalizeServer(serverInput.getText().toString());
            String code = codeInput.getText().toString().trim().replaceAll("\\s+", "");
            prefs.edit().putString(KEY_SERVER, base).apply();
            serverInput.setText(base);
            setupStatus.setText("");
            codeInput.setText("");
            String url = base + "/" + (code.isEmpty() ? "" : "?pair=" + Uri.encode(code));
            loadUrl(url);
        } catch (IllegalArgumentException err) {
            setupStatus.setText(err.getMessage());
        }
    }

    private final class NativeBridge {
        @JavascriptInterface
        public void scanQr() {
            runOnUiThread(() -> {
                if (webView != null && webView.getVisibility() == View.VISIBLE) {
                    startActivityForResult(new Intent(MainActivity.this, ScanActivity.class), REQ_SCAN_WEB);
                }
            });
        }

        @JavascriptInterface
        public void handleScannedPairing(String raw) {
            runOnUiThread(() -> applyScannedQr(raw));
        }
    }

    private void scanError(String message) {
        setupStatus.setText(message);
        if (setupView.getVisibility() != View.VISIBLE) {
            Toast.makeText(this, message, Toast.LENGTH_LONG).show();
        }
    }

    private void applyScannedQr(String text) {
        String raw = text == null ? "" : text.trim();
        if (raw.isEmpty()) return;
        String lower = raw.toLowerCase();
        if (lower.startsWith("http://") || lower.startsWith("https://")) {
            Uri uri = Uri.parse(raw);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
            String host = uri.getHost();
            if (!scheme.equals("https") || host == null || host.isEmpty()) {
                scanError("Use the https:// Tailscale pairing link from sheyna remote on.");
                return;
            }
            int port = uri.getPort();
            String base = "https://" + host + (port > 0 ? ":" + port : "");
            String code = uri.getQueryParameter("pair");
            serverInput.setText(base);
            codeInput.setText(code == null ? "" : code);
            connectFromSetup();
            return;
        }
        if (raw.matches("[A-Za-z0-9]{4}-[A-Za-z0-9]{4}")) {
            codeInput.setText(raw.toUpperCase());
            String server = serverInput.getText().toString().trim();
            if (!server.isEmpty()) {
                connectFromSetup();
            } else {
                scanError("Enter the sheyna URL first, or scan the full pairing QR code.");
            }
            return;
        }
        scanError("That QR code is not a sheyna pairing link.");
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if ((requestCode != REQ_SCAN_SETUP && requestCode != REQ_SCAN_WEB) || resultCode != RESULT_OK || data == null) return;
        String qr = data.getStringExtra(ScanActivity.EXTRA_QR);
        if (qr == null || qr.trim().isEmpty()) return;
        if (requestCode == REQ_SCAN_WEB) {
            if (webView != null) {
                String quoted = JSONObject.quote(qr);
                webView.evaluateJavascript(
                    "(function(){if(window.sheynaScanResult){window.sheynaScanResult(" + quoted + ");return 'ok';}return 'none';})()",
                    null);
            }
            return;
        }
        applyScannedQr(qr);
    }

    private void loadSavedServer() {
        String saved = prefs.getString(KEY_SERVER, "");
        if (saved == null || saved.isEmpty()) {
            showSetup();
            return;
        }
        loadUrl(saved + "/");
    }

    private void loadUrl(String url) {
        pageFailed = false;
        showWeb();
        webView.clearHistory();
        webView.loadUrl(url);
    }

    private void showSetup() {
        webView.stopLoading();
        webView.setVisibility(View.GONE);
        errorView.setVisibility(View.GONE);
        setupView.setVisibility(View.VISIBLE);
        String saved = prefs.getString(KEY_SERVER, "");
        if (saved != null && !saved.isEmpty()) serverInput.setText(saved);
        setupStatus.setText("");
        serverInput.requestFocus();
    }

    private void showWeb() {
        setupView.setVisibility(View.GONE);
        errorView.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
    }

    private void showError(String message) {
        setupView.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        errorView.setVisibility(View.VISIBLE);
        errorMessage.setText(message);
    }

    private void handleWebPermission(PermissionRequest request) {
        runOnUiThread(() -> {
            boolean wantsAudio = false;
            for (String resource : request.getResources()) {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) wantsAudio = true;
            }
            if (!wantsAudio) {
                request.deny();
                return;
            }
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                return;
            }
            pendingPermission = request;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_AUDIO);
        });
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_AUDIO || pendingPermission == null) return;
        PermissionRequest request = pendingPermission;
        pendingPermission = null;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (granted) request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        else request.deny();
    }

    private static final String CLOSE_OVERLAY_JS =
        "(function(){"
        + "var d=document.getElementById('drawer'),s=document.getElementById('sheet');"
        + "var open=(d&&!d.classList.contains('hidden'))||(s&&!s.classList.contains('hidden'));"
        + "if(open){"
        + "if(history.state&&history.state.overlay===true){history.back();}else{window.dispatchEvent(new PopStateEvent('popstate'));}"
        + "return 'closed';}"
        + "if(history.state&&history.state.overlay===true){history.back();return 'closed';}"
        + "return 'none';})()";

    private void handleBack() {
        if (webView.getVisibility() != View.VISIBLE) {
            finish();
            return;
        }
        webView.evaluateJavascript(CLOSE_OVERLAY_JS, value -> {
            if (value != null && value.contains("closed")) return;
            if (webView.canGoBack()) webView.goBack();
            else finish();
        });
    }

    @Override
    public void onBackPressed() {
        handleBack();
    }

    @Override
    protected void onStop() {
        // A hands-free tap can outlive the touch. Cancel it when leaving the app.
        if (webView != null) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('sheyna-mic-cancel'))", null);
        }
        super.onStop();
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.onPause();
            CookieManager.getInstance().flush();
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.loadUrl("about:blank");
            webView.destroy();
        }
        super.onDestroy();
    }
}
