// SPDX-License-Identifier: AGPL-3.0-or-later
// Starts Node (nodejs-mobile) with the given arguments and sends its output
// to the Android log, so the app core runs like it does on a computer.
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "node.h"

static int pipe_stdout[2], pipe_stderr[2];

static void *log_thread(void *arg) {
    int fd = *(int *)arg;
    const char *tag = fd == pipe_stdout[0] ? "um-node" : "um-node-err";
    char buf[2048];
    ssize_t n;
    while ((n = read(fd, buf, sizeof buf - 1)) > 0) {
        if (buf[n - 1] == '\n') n--;
        buf[n] = 0;
        __android_log_write(ANDROID_LOG_INFO, tag, buf);
    }
    return nullptr;
}

static void redirect_output() {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    pipe(pipe_stdout);
    pipe(pipe_stderr);
    dup2(pipe_stdout[1], STDOUT_FILENO);
    dup2(pipe_stderr[1], STDERR_FILENO);
    pthread_t a, b;
    pthread_create(&a, nullptr, log_thread, &pipe_stdout[0]);
    pthread_create(&b, nullptr, log_thread, &pipe_stderr[0]);
    pthread_detach(a);
    pthread_detach(b);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_unifiedmessenger_app_NodeService_startNode(JNIEnv *env, jclass, jobjectArray arguments) {
    jsize count = env->GetArrayLength(arguments);
    std::vector<std::string> args;
    size_t total = 0;
    for (jsize i = 0; i < count; i++) {
        auto js = (jstring)env->GetObjectArrayElement(arguments, i);
        const char *s = env->GetStringUTFChars(js, nullptr);
        args.emplace_back(s);
        total += strlen(s) + 1;
        env->ReleaseStringUTFChars(js, s);
    }
    // Node wants its arguments in one block of memory.
    char *block = (char *)calloc(total, 1);
    std::vector<char *> argv;
    char *pos = block;
    for (auto &a : args) {
        memcpy(pos, a.c_str(), a.size());
        argv.push_back(pos);
        pos += a.size() + 1;
    }
    redirect_output();
    int r = node::Start((int)argv.size(), argv.data());
    free(block);
    return (jint)r;
}
