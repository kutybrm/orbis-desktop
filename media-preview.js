import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import GstApp from 'gi://GstApp?version=1.0';
import GstVideo from 'gi://GstVideo?version=1.0';
import St from 'gi://St';

import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {t} from './localization.js';

function formatTime(time) {
    const seconds = Math.max(0, Math.floor(time / Gst.SECOND));
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

export class MediaPreview {
    constructor(entry, width, height, onError) {
        Gst.init(null);
        this._onError = onError;
        this._position = 0;
        this._duration = 0;
        this._ready = false;
        this._playing = false;
        this._seekable = false;
        this._openedAt = GLib.get_monotonic_time();

        const isVideo = entry.kind.startsWith('video/');
        const pipeline = Gst.ElementFactory.make('playbin', null);
        if (!pipeline)
            throw new Error('GStreamer playbin is unavailable');
        if (isVideo) {
            const maxWidth = Math.min(960, width);
            const maxHeight = Math.min(540, height - 64);
            this._frameBounds = {width, height: height - 64};
            const sink = Gst.parse_bin_from_description(
                'videoconvert ! videoscale ! ' +
                `video/x-raw,format=RGBA,width=(int)[1,${maxWidth}],height=(int)[1,${maxHeight}],pixel-aspect-ratio=(fraction)1/1 ! ` +
                'appsink name=preview max-buffers=1 drop=true wait-on-eos=false', true);
            this._video = sink.get_by_name('preview');
            if (!(this._video instanceof GstApp.AppSink))
                throw new Error('GStreamer appsink is unavailable');
            pipeline.set_property('video-sink', sink);
        } else {
            pipeline.set_property('video-sink', Gst.ElementFactory.make('fakesink', null));
        }
        pipeline.set_property('uri', entry.file.get_uri());

        this.actor = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macdesktop-media-preview',
            x_expand: true,
            y_expand: true,
        });
        const viewport = new St.Bin({
            style_class: isVideo ? 'macdesktop-media-video' : 'macdesktop-media-audio',
            x_expand: true,
            y_expand: true,
        });
        if (isVideo) {
            this._frame = new Clutter.Actor({
                content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            viewport.set_child(this._frame);
        } else {
            viewport.set_child(new St.Icon({
                icon_name: 'audio-x-generic-symbolic',
                icon_size: 88,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        this.actor.add_child(viewport);

        const controls = new St.BoxLayout({style_class: 'macdesktop-media-controls'});
        this._playIcon = new St.Icon({icon_name: 'media-playback-start-symbolic', icon_size: 18});
        this.playButton = new St.Button({
            style_class: 'macdesktop-preview-control',
            child: this._playIcon,
            accessible_name: t('Play'),
            can_focus: false,
            reactive: false,
        });
        this.playButton.connect('clicked', () => this._togglePlayback());
        controls.add_child(this.playButton);
        this.progress = new Slider(0);
        this.progress.add_style_class_name('macdesktop-media-progress');
        this.progress.accessible_name = t('Playback position');
        this.progress.reactive = this.progress.can_focus = false;
        this.progress.connect('drag-begin', () => {
            this._dragging = true;
        });
        this.progress.connect('drag-end', () => {
            if (!this._dragging)
                return;
            this._dragging = false;
            this._seek();
        });
        this.progress.connect('notify::value', () => {
            if (this._dragging)
                this._showTime(this.progress.value * this._duration);
            else if (!this._updatingProgress)
                this._seek();
        });
        controls.add_child(this.progress);
        this._time = new St.Label({
            text: '0:00 / —',
            style_class: 'macdesktop-media-time',
            y_align: Clutter.ActorAlign.CENTER,
        });
        controls.add_child(this._time);
        this.actor.add_child(controls);
        this.actor.connect('destroy', () => this.stop());

        this._pipeline = pipeline;
        this._bus = pipeline.get_bus();
    }

    start() {
        if (this._pipeline.set_state(Gst.State.PAUSED) === Gst.StateChangeReturn.FAILURE) {
            this._fail();
            return;
        }
        this._source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._video ? 41 : 100, () => {
            try {
                this._tick();
            } catch (error) {
                console.debug('MacDesktop media: ' + error.message);
                this._fail();
            }
            return this._pipeline ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        });
    }

    stop() {
        if (!this._pipeline)
            return;
        const pipeline = this._pipeline;
        this._pipeline = null;
        this._bus = null;
        this._video = null;
        this._playing = false;
        if (this._source) {
            GLib.source_remove(this._source);
            this._source = 0;
        }
        pipeline.set_state(Gst.State.NULL);
    }

    _fail() {
        const onError = this._onError;
        this.stop();
        onError();
    }

    _tick() {
        const pipeline = this._pipeline;
        const message = this._bus.pop_filtered(Gst.MessageType.ASYNC_DONE | Gst.MessageType.ERROR | Gst.MessageType.EOS);
        switch (message?.type) {
        case Gst.MessageType.ERROR: {
            const [error] = message.parse_error();
            console.debug('MacDesktop media: ' + error.message);
            this._fail();
            return;
        }
        case Gst.MessageType.ASYNC_DONE:
            if (!this._ready) {
                this._ready = true;
                this.playButton.reactive = this.playButton.can_focus = true;
                const query = Gst.Query.new_seeking(Gst.Format.TIME);
                if (pipeline.query(query))
                    this._seekable = query.parse_seeking()[1];
            }
            this._seeking = false;
            break;
        case Gst.MessageType.EOS:
            this._atEnd = true;
            pipeline.set_state(Gst.State.PAUSED);
            this._setPlaying(false);
            break;
        }

        if (!this._ready && GLib.get_monotonic_time() - this._openedAt > 10 * GLib.USEC_PER_SEC) {
            this._fail();
            return;
        }
        const sample = this._playing ? this._video?.try_pull_sample(0) : this._video?.try_pull_preroll(0);
        if (sample)
            this._showFrame(sample);
        if (!this._ready || this._dragging || this._seeking)
            return;
        if (!this._duration) {
            const [known, duration] = pipeline.query_duration(Gst.Format.TIME);
            if (known && duration > 0) {
                this._duration = duration;
                this.progress.reactive = this.progress.can_focus = this._seekable;
            }
        }
        const [known, position] = pipeline.query_position(Gst.Format.TIME);
        if (known)
            this._position = this._atEnd && this._duration ? this._duration : position;
        this._showTime(this._position);
        this._updatingProgress = true;
        this.progress.value = this._duration ? Math.clamp(this._position / this._duration, 0, 1) : 0;
        this._updatingProgress = false;
    }

    _showFrame(sample) {
        const buffer = sample.get_buffer();
        const info = GstVideo.VideoInfo.new_from_caps(sample.get_caps());
        const {width, height} = info;
        const stride = info.stride[0];
        if (buffer.get_size() !== info.size)
            throw new Error('Unexpected video buffer layout');
        const bytes = buffer.extract_dup(info.offset[0], stride * height);
        if (width !== this._frameWidth || height !== this._frameHeight) {
            this._frameWidth = width;
            this._frameHeight = height;
            const scale = Math.min(this._frameBounds.width / width, this._frameBounds.height / height);
            this._frame.set_size(width * scale, height * scale);
            this._frame.content = St.ImageContent.new_with_preferred_size(width, height);
        }
        this._frame.content.set_bytes(global.stage.context.get_backend().get_cogl_context(),
            new GLib.Bytes(bytes), Cogl.PixelFormat.RGBA_8888, width, height, stride);
    }

    _showTime(position) {
        this._time.text = `${formatTime(position)} / ${this._duration ? formatTime(this._duration) : '—'}`;
    }

    _seek() {
        if (!this._pipeline || !this._seekable || !this._duration)
            return;
        const position = Math.min(this._duration - 1, Math.round(this.progress.value * this._duration));
        if (this._pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.ACCURATE, position)) {
            this._atEnd = false;
            this._seeking = true;
            this._position = position;
            this._showTime(position);
        }
    }

    _togglePlayback() {
        if (!this._pipeline || !this._ready)
            return;
        if (this._atEnd && !this._playing) {
            this.progress.value = 0;
            if (this._atEnd)
                return;
        }
        const playing = !this._playing;
        const target = playing ? Gst.State.PLAYING : Gst.State.PAUSED;
        if (this._pipeline.set_state(target) === Gst.StateChangeReturn.FAILURE)
            this._fail();
        else
            this._setPlaying(playing);
    }

    _setPlaying(playing) {
        this._playing = playing;
        this._playIcon.icon_name = playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this.playButton.accessible_name = playing ? t('Pause') : t('Play');
    }
}
