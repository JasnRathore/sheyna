package dev.sheyna.remote;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.hardware.Camera;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.LuminanceSource;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.common.HybridBinarizer;

import java.util.Collections;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;

/** Full-screen camera QR scanner returning the raw QR text in {@link #EXTRA_QR}. */
public class ScanActivity extends Activity implements SurfaceHolder.Callback {
    public static final String EXTRA_QR = "qr";
    private static final int REQUEST_CAMERA = 71;

    private SurfaceView previewView;
    private SurfaceHolder surfaceHolder;
    private Camera camera;
    private int previewWidth = 1280;
    private int previewHeight = 720;
    private HandlerThread decodeThread;
    private Handler decodeHandler;
    private volatile boolean decoding = false;
    private volatile boolean finished = false;
    private MultiFormatReader reader;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        window.setStatusBarColor(Color.parseColor("#101011"));
        window.setNavigationBarColor(Color.parseColor("#08080a"));
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        previewView = new SurfaceView(this);
        previewView.getHolder().addCallback(this);
        root.addView(previewView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        QrOverlayView overlay = new QrOverlayView(this);
        root.addView(overlay, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        LinearLayout bottom = new LinearLayout(this);
        bottom.setOrientation(LinearLayout.VERTICAL);
        bottom.setGravity(Gravity.CENTER_HORIZONTAL);
        bottom.setPadding(dp(24), dp(12), dp(24), dp(28));

        TextView hint = new TextView(this);
        hint.setText("Point the camera at the sheyna pairing QR code");
        hint.setTextColor(Color.WHITE);
        hint.setTextSize(14);
        hint.setGravity(Gravity.CENTER);
        bottom.addView(hint);

        Button manual = new Button(this);
        manual.setText("Enter code instead");
        manual.setAllCaps(false);
        manual.setTextColor(Color.WHITE);
        manual.setTextSize(15);
        manual.setBackgroundResource(R.drawable.bg_button_secondary);
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(50));
        buttonParams.topMargin = dp(14);
        manual.setLayoutParams(buttonParams);
        manual.setOnClickListener(v -> {
            setResult(RESULT_CANCELED);
            finish();
        });
        bottom.addView(manual);

        FrameLayout.LayoutParams bottomParams = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        root.addView(bottom, bottomParams);
        setContentView(root);

        decodeThread = new HandlerThread("sheyna-qr-decode");
        decodeThread.start();
        decodeHandler = new Handler(decodeThread.getLooper());
        reader = new MultiFormatReader();
        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        reader.setHints(hints);

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQUEST_CAMERA);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void startCameraIfReady() {
        if (finished || camera != null || surfaceHolder == null) return;
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return;
        try {
            Camera.CameraInfo info = new Camera.CameraInfo();
            int cameraId = 0;
            int count = Camera.getNumberOfCameras();
            for (int i = 0; i < count; i++) {
                Camera.getCameraInfo(i, info);
                if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) {
                    cameraId = i;
                    break;
                }
            }
            Camera opened = Camera.open(cameraId);
            Camera.Parameters params = opened.getParameters();
            List<Camera.Size> sizes = params.getSupportedPreviewSizes();
            Camera.Size best = null;
            if (sizes != null) {
                for (Camera.Size size : sizes) {
                    if (size.width > 1440 || size.height > 1080) continue;
                    if (best == null || size.width * size.height > best.width * best.height) best = size;
                }
                if (best == null) best = sizes.get(0);
            }
            if (best != null) {
                previewWidth = best.width;
                previewHeight = best.height;
                params.setPreviewSize(previewWidth, previewHeight);
            }
            params.setPreviewFormat(android.graphics.ImageFormat.NV21);
            List<String> focusModes = params.getSupportedFocusModes();
            if (focusModes != null && focusModes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            }
            opened.setParameters(params);
            opened.setDisplayOrientation(90);
            opened.setPreviewDisplay(surfaceHolder);
            final int bufferSize = previewWidth * previewHeight * 3 / 2;
            opened.addCallbackBuffer(new byte[bufferSize]);
            opened.setPreviewCallbackWithBuffer((data, cam) -> {
                if (finished) return;
                if (decoding) {
                    // Drop this frame; keep one callback buffer in circulation.
                    try {
                        cam.addCallbackBuffer(data);
                    } catch (RuntimeException ignored) {
                    }
                    return;
                }
                decoding = true;
                decodeHandler.post(() -> {
                    try {
                        if (!finished) {
                            String text = decodeFrame(data, previewWidth, previewHeight);
                            if (text != null && !text.trim().isEmpty()) {
                                finishWithResult(text.trim());
                                return;
                            }
                        }
                    } finally {
                        decoding = false;
                        if (!finished && cam != null) {
                            try {
                                cam.addCallbackBuffer(data);
                            } catch (RuntimeException ignored) {
                            }
                        }
                    }
                });
            });
            opened.startPreview();
            camera = opened;
        } catch (Exception err) {
            Toast.makeText(this, "Could not start the camera: " + err.getMessage(), Toast.LENGTH_LONG).show();
            setResult(RESULT_CANCELED);
            finish();
        }
    }

    private String decodeFrame(byte[] data, int width, int height) {
        PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false);
        String normal = tryDecode(source);
        if (normal != null) return normal;
        try {
            return tryDecode(source.invert());
        } catch (Exception err) {
            return null;
        }
    }

    private String tryDecode(LuminanceSource source) {
        try {
            BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(source));
            return reader.decodeWithState(bitmap).getText();
        } catch (Exception err) {
            return null;
        } finally {
            reader.reset();
        }
    }

    private void finishWithResult(String text) {
        if (finished) return;
        finished = true;
        runOnUiThread(() -> {
            Intent data = new Intent();
            data.putExtra(EXTRA_QR, text);
            setResult(RESULT_OK, data);
            finish();
        });
    }

    private void releaseCamera() {
        if (camera != null) {
            try {
                camera.setPreviewCallbackWithBuffer(null);
                camera.stopPreview();
                camera.release();
            } catch (RuntimeException ignored) {
            }
            camera = null;
        }
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        surfaceHolder = holder;
        startCameraIfReady();
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        surfaceHolder = holder;
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        surfaceHolder = null;
        releaseCamera();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_CAMERA) return;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            startCameraIfReady();
        } else {
            Toast.makeText(this, "Camera permission is needed to scan the QR code.", Toast.LENGTH_LONG).show();
            setResult(RESULT_CANCELED);
            finish();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        startCameraIfReady();
    }

    @Override
    protected void onPause() {
        releaseCamera();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        finished = true;
        releaseCamera();
        if (decodeThread != null) decodeThread.quitSafely();
        super.onDestroy();
    }

    /** Dim scrim with a clear square viewfinder and corner brackets. */
    private static final class QrOverlayView extends View {
        private final Paint scrim = new Paint();
        private final Paint corner = new Paint();
        private final Path path = new Path();

        QrOverlayView(Context context) {
            super(context);
            scrim.setColor(0x99000000);
            scrim.setStyle(Paint.Style.FILL);
            corner.setColor(0xFF7C92FF);
            corner.setStyle(Paint.Style.STROKE);
            corner.setStrokeWidth(dp(4));
            corner.setStrokeCap(Paint.Cap.ROUND);
        }

        private float dp(float value) {
            return value * getResources().getDisplayMetrics().density;
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            int width = getWidth();
            int height = getHeight();
            float size = Math.min(width, height) * 0.68f;
            float left = (width - size) / 2f;
            float top = Math.max(dp(70), (height - size) / 2f - dp(40));
            RectF box = new RectF(left, top, left + size, top + size);

            path.reset();
            path.setFillType(Path.FillType.EVEN_ODD);
            path.addRect(0, 0, width, height, Path.Direction.CW);
            path.addRoundRect(box, dp(22), dp(22), Path.Direction.CW);
            canvas.drawPath(path, scrim);

            float len = dp(34);
            float inset = dp(2);
            float l = box.left + inset, t = box.top + inset, r = box.right - inset, b = box.bottom - inset;
            canvas.drawLine(l, t, l + len, t, corner);
            canvas.drawLine(l, t, l, t + len, corner);
            canvas.drawLine(r, t, r - len, t, corner);
            canvas.drawLine(r, t, r, t + len, corner);
            canvas.drawLine(l, b, l + len, b, corner);
            canvas.drawLine(l, b, l, b - len, corner);
            canvas.drawLine(r, b, r - len, b, corner);
            canvas.drawLine(r, b, r, b - len, corner);
        }
    }
}
