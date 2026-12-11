/* Emits fixed BGRx pixels on a private PipeWire daemon for the capture smoke test. */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <pipewire/pipewire.h>
#include <spa/buffer/meta.h>
#include <spa/param/video/format-utils.h>

enum { width = 320, height = 240, stride = width * 4 };

struct fixture {
    struct pw_main_loop *loop;
    struct pw_stream *stream;
    int announced;
    int rotated;
};

static void write_frame(void *opaque)
{
    struct fixture *fixture = opaque;
    struct pw_buffer *buffer = pw_stream_dequeue_buffer(fixture->stream);
    if (!buffer)
        return;

    struct spa_buffer *spa_buffer = buffer->buffer;
    if (spa_buffer->n_datas == 0) {
        pw_stream_queue_buffer(fixture->stream, buffer);
        return;
    }
    struct spa_data *data = &spa_buffer->datas[0];
    if (spa_buffer->n_datas == 1 && data->data && data->chunk && data->maxsize >= stride * height) {
        uint32_t *pixels = data->data;
        for (unsigned int i = 0; i < width * height; ++i)
            pixels[i] = 0x00996611;
        data->chunk->offset = 0;
        data->chunk->size = stride * height;
        data->chunk->stride = stride;
        data->chunk->flags = 0;

        struct spa_meta_region *crop = spa_buffer_find_meta_data(spa_buffer, SPA_META_VideoCrop, sizeof(*crop));
        if (crop)
            crop->region = SPA_REGION(0, 0, width, height);
        struct spa_meta_videotransform *transform = spa_buffer_find_meta_data(spa_buffer, SPA_META_VideoTransform, sizeof(*transform));
        if (transform)
            transform->transform = fixture->rotated ? SPA_META_TRANSFORMATION_180 : SPA_META_TRANSFORMATION_None;
    }
    pw_stream_queue_buffer(fixture->stream, buffer);
}

static void tick(void *opaque, uint64_t expirations)
{
    struct fixture *fixture = opaque;
    (void)expirations;
    if (pw_stream_get_state(fixture->stream, NULL) == PW_STREAM_STATE_STREAMING)
        pw_stream_trigger_process(fixture->stream);
}

static void state_changed(void *opaque, enum pw_stream_state previous,
                          enum pw_stream_state state, const char *error)
{
    struct fixture *fixture = opaque;
    (void)previous;
    if (!fixture->announced && state == PW_STREAM_STATE_PAUSED) {
        printf("%u\n", pw_stream_get_node_id(fixture->stream));
        fflush(stdout);
        fixture->announced = 1;
    }
    if (state == PW_STREAM_STATE_ERROR) {
        fprintf(stderr, "PipeWire fixture: %s\n", error);
        pw_main_loop_quit(fixture->loop);
    }
}

static void buffers_for_video(void *opaque, uint32_t id, const struct spa_pod *format)
{
    if (id != SPA_PARAM_Format || !format)
        return;
    struct fixture *fixture = opaque;
    uint8_t storage[512];
    struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *params[] = {
        spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
            SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 2, 8),
            SPA_PARAM_BUFFERS_blocks, SPA_POD_Int(1),
            SPA_PARAM_BUFFERS_size, SPA_POD_Int(stride * height),
            SPA_PARAM_BUFFERS_stride, SPA_POD_Int(stride),
            SPA_PARAM_BUFFERS_dataType, SPA_POD_Int((1 << SPA_DATA_MemFd) | (1 << SPA_DATA_MemPtr))),
        spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
            SPA_PARAM_META_type, SPA_POD_Id(SPA_META_VideoCrop),
            SPA_PARAM_META_size, SPA_POD_Int(sizeof(struct spa_meta_region))),
        spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
            SPA_PARAM_META_type, SPA_POD_Id(SPA_META_VideoTransform),
            SPA_PARAM_META_size, SPA_POD_Int(sizeof(struct spa_meta_videotransform))),
    };
    pw_stream_update_params(fixture->stream, params, SPA_N_ELEMENTS(params));
}

int main(int argc, char **argv)
{
    pw_init(NULL, NULL);
    struct fixture fixture = {0};
    fixture.rotated = argc == 2 && strcmp(argv[1], "rotate") == 0;
    fixture.loop = pw_main_loop_new(NULL);
    if (!fixture.loop)
        return EXIT_FAILURE;
    struct pw_loop *loop = pw_main_loop_get_loop(fixture.loop);
    const struct pw_stream_events events = {
        PW_VERSION_STREAM_EVENTS,
        .state_changed = state_changed,
        .param_changed = buffers_for_video,
        .process = write_frame,
    };
    fixture.stream = pw_stream_new_simple(loop, "ScreenInvite RGB fixture",
        pw_properties_new(PW_KEY_MEDIA_CLASS, "Video/Source", PW_KEY_NODE_NAME, "screeninvite-test-pattern", NULL), &events, &fixture);
    if (!fixture.stream)
        return EXIT_FAILURE;

    uint8_t storage[256];
    struct spa_pod_builder builder = SPA_POD_BUILDER_INIT(storage, sizeof(storage));
    const struct spa_pod *format = spa_pod_builder_add_object(&builder, SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
        SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video),
        SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw),
        SPA_FORMAT_VIDEO_format, SPA_POD_Id(SPA_VIDEO_FORMAT_BGRx),
        SPA_FORMAT_VIDEO_size, SPA_POD_Rectangle(&SPA_RECTANGLE(width, height)),
        SPA_FORMAT_VIDEO_framerate, SPA_POD_Fraction(&SPA_FRACTION(30, 1)));
    if (pw_stream_connect(fixture.stream, PW_DIRECTION_OUTPUT, PW_ID_ANY,
                          PW_STREAM_FLAG_DRIVER | PW_STREAM_FLAG_MAP_BUFFERS, &format, 1) < 0)
        return EXIT_FAILURE;
    struct spa_source *timer = pw_loop_add_timer(loop, tick, &fixture);
    struct timespec period = {0, 33333333};
    pw_loop_update_timer(loop, timer, &period, &period, false);
    pw_main_loop_run(fixture.loop);
    pw_stream_destroy(fixture.stream);
    pw_main_loop_destroy(fixture.loop);
    return EXIT_SUCCESS;
}
