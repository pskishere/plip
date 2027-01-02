#include "llama.h"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {
constexpr int context_size = 4096;
constexpr int batch_size = 256;
constexpr int min_output_limit = 512;
constexpr int max_output_limit = 2048;

std::atomic<bool> g_interrupt{false};

struct InterruptedError final : std::runtime_error {
    InterruptedError() : std::runtime_error("__PLIP_LOCAL_MT_CANCELLED__") {}
};

bool abort_callback(void*) noexcept {
    return g_interrupt.load(std::memory_order_acquire);
}

int source_text_char_count(const char* prompt) noexcept {
    const char* separator = std::strstr(prompt, "\n\n");
    const char* text = separator ? separator + 2 : prompt;
    int chars = 0;
    for (const auto* p = reinterpret_cast<const unsigned char*>(text); *p != '\0'; ++p) {
        if ((*p & 0xC0u) != 0x80u) {
            ++chars;
        }
    }
    return chars;
}

using Model = std::unique_ptr<llama_model, decltype(&llama_model_free)>;
using Context = std::unique_ptr<llama_context, decltype(&llama_free)>;
using Batch = std::unique_ptr<llama_batch_ext, decltype(&llama_batch_ext_free)>;
using Sampler = std::unique_ptr<llama_sampler, decltype(&llama_sampler_free)>;

class Translator {
public:
    explicit Translator(const char* path)
        : path_(path), model_(load_model(path), llama_model_free),
          context_(new_context(model_.get()), llama_free),
          batch_(llama_batch_ext_init(context_.get()), llama_batch_ext_free),
          vocab_(llama_model_get_vocab(model_.get())) {
        if (!batch_ || !vocab_) {
            throw std::runtime_error("无法初始化混元本地翻译任务");
        }
    }

    const std::string& path() const { return path_; }

    std::string translate(const char* prompt) {
        if (g_interrupt.load(std::memory_order_acquire)) {
            throw InterruptedError();
        }
        const auto tokens = prompt_tokens(prompt);
        const auto length = static_cast<int>(tokens.size());
        auto* mem = llama_get_memory(context_.get());
        if (!mem) {
            throw std::runtime_error("无法访问混元翻译推理缓存");
        }

        // Reuse the shared instruction prompt prefix in KV cache when possible,
        // keeping at least the final prompt token so output logits are computed.
        int common_prefix = 0;
        const int max_prefix = std::min(
            static_cast<int>(cached_prompt_tokens_.size()),
            std::max(0, length - 1));
        while (common_prefix < max_prefix && cached_prompt_tokens_[common_prefix] == tokens[common_prefix]) {
            ++common_prefix;
        }
        if (common_prefix > 0) {
            const auto pos_min = llama_memory_seq_pos_min(mem, 0);
            const auto pos_max = llama_memory_seq_pos_max(mem, 0);
            if (pos_min != 0
                || pos_max < static_cast<llama_pos>(common_prefix - 1)
                || !llama_memory_seq_rm(mem, 0, static_cast<llama_pos>(common_prefix), -1)) {
                llama_memory_clear(mem, false);
                common_prefix = 0;
            }
        } else {
            llama_memory_clear(mem, false);
        }
        cached_prompt_tokens_.clear();

        int prefilled = common_prefix;
        for (int start = common_prefix; start < length; start += batch_size) {
            if (g_interrupt.load(std::memory_order_acquire)) {
                cached_prompt_tokens_.assign(tokens.begin(), tokens.begin() + prefilled);
                throw InterruptedError();
            }
            const int end = std::min(start + batch_size, length);
            llama_batch_ext_clear(batch_.get());
            for (int i = start; i < end; ++i) {
                add_token(tokens[i], i, i == length - 1);
            }
            decode();
            prefilled = end;
        }
        cached_prompt_tokens_ = tokens;

        Sampler sampler(llama_sampler_chain_init(llama_sampler_chain_default_params()), llama_sampler_free);
        if (!sampler) {
            throw std::runtime_error("无法初始化混元本地翻译采样器");
        }
        llama_sampler_chain_add(sampler.get(),
            llama_sampler_init_penalties(llama_vocab_n_tokens(vocab_), 64, 1.05f, 0, 0));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_top_k(20));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_top_p(0.6f, 1));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_temp(0.4f));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_dist(LLAMA_DEFAULT_SEED));

        const int input_chars = source_text_char_count(prompt);
        const int dynamic_output_limit = std::clamp(input_chars * 4, min_output_limit, max_output_limit);
        const int limit = std::min(dynamic_output_limit, context_size - length);
        std::vector<llama_token> output;
        output.reserve(std::max(0, limit));
        for (int i = 0; i < limit; ++i) {
            if (g_interrupt.load(std::memory_order_acquire)) {
                throw InterruptedError();
            }
            const auto token = llama_sampler_sample(sampler.get(), context_.get(), -1);
            if (g_interrupt.load(std::memory_order_acquire)) {
                throw InterruptedError();
            }
            if (token < 0) {
                cached_prompt_tokens_.clear();
                throw std::runtime_error("混元本地翻译采样失败");
            }
            if (llama_vocab_is_eog(vocab_, token)) {
                return detokenize(output);
            }
            output.push_back(token);
            llama_batch_ext_clear(batch_.get());
            add_token(token, length + i, true);
            decode();
        }
        throw std::runtime_error("混元本地翻译未完成，请缩短单次翻译的文本");
    }

private:
    static llama_model* load_model(const char* path) {
        static std::once_flag initialized;
        std::call_once(initialized, llama_backend_init);
        auto params = llama_model_default_params();
        params.load_mode = LLAMA_LOAD_MODE_MMAP;
        params.n_gpu_layers = 0;
        auto* model = llama_model_load_from_file(path, params);
        if (!model) {
            throw std::runtime_error("无法加载混元翻译模型");
        }
        return model;
    }

    static llama_context* new_context(llama_model* model) {
        auto params = llama_context_default_params();
        params.n_ctx = context_size;
        params.n_batch = batch_size;
        params.n_ubatch = 128;
        const auto threads = std::thread::hardware_concurrency();
        params.n_threads = params.n_threads_batch =
            threads > 2 ? std::min(4u, threads - 2) : 1;
        params.abort_callback = abort_callback;
        params.abort_callback_data = nullptr;
        params.no_perf = true;
        auto* context = llama_init_from_model(model, params);
        if (!context) {
            throw std::runtime_error("无法为混元翻译模型分配推理内存");
        }
        return context;
    }

    std::vector<llama_token> prompt_tokens(const char* prompt) const {
        const auto* chat_template = llama_model_chat_template(model_.get(), nullptr);
        const auto size = std::strlen(prompt);
        if (size > 64 * 1024) {
            throw std::runtime_error("翻译文本过长，请分段翻译");
        }
        std::vector<char> formatted(size + 256);
        const llama_chat_message message{"user", prompt};
        const auto length = chat_template
            ? llama_chat_apply_template(chat_template, &message, 1, true, formatted.data(), formatted.size())
            : -1;
        if (length <= 0 || static_cast<std::size_t>(length) > formatted.size()) {
            throw std::runtime_error("混元翻译模型的对话模板无效");
        }
        std::vector<llama_token> tokens(context_size);
        const auto count = llama_tokenize(
            vocab_, formatted.data(), length, tokens.data(), context_size, true, true);
        if (count <= 0 || count >= context_size) {
            throw std::runtime_error("翻译文本超出混元模型的上下文长度");
        }
        tokens.resize(count);
        return tokens;
    }

    void add_token(llama_token token, llama_pos position, bool output) const {
        const auto index = llama_batch_ext_add_token(batch_.get(), 0, token);
        if (index < 0 || !llama_batch_ext_set_pos(batch_.get(), index, &position)
            || !llama_batch_ext_set_output_logits(batch_.get(), index, output)) {
            throw std::runtime_error("无法处理混元翻译输入");
        }
    }

    void decode() {
        const auto rc = llama_process(context_.get(), LLAMA_PROCESS_TYPE_DECODE, batch_.get());
        if (rc == 2 || g_interrupt.load(std::memory_order_acquire)) {
            cached_prompt_tokens_.clear();
            throw InterruptedError();
        }
        if (rc != 0) {
            cached_prompt_tokens_.clear();
            throw std::runtime_error("混元本地翻译推理失败");
        }
    }

    std::string detokenize(const std::vector<llama_token>& output) const {
        if (output.empty()) {
            throw std::runtime_error("混元本地翻译返回空结果");
        }
        std::vector<char> bytes(output.size() * 4 + 1);
        auto length = llama_detokenize(
            vocab_, output.data(), output.size(), bytes.data(), bytes.size(), true, false);
        if (length < 0) {
            bytes.resize(-length);
            length = llama_detokenize(
                vocab_, output.data(), output.size(), bytes.data(), bytes.size(), true, false);
        }
        if (length <= 0) {
            throw std::runtime_error("无法读取混元本地翻译结果");
        }
        return std::string(bytes.data(), length);
    }

    std::string path_;
    Model model_;
    Context context_;
    Batch batch_;
    const llama_vocab* vocab_;
    std::vector<llama_token> cached_prompt_tokens_;
};

std::mutex translator_mutex;
std::unique_ptr<Translator> translator;
} // namespace

extern "C" __attribute__((visibility("default"))) void plip_local_mt_interrupt() noexcept {
    g_interrupt.store(true, std::memory_order_release);
}

extern "C" __attribute__((visibility("default"))) char* plip_local_mt_translate(
    const char* path, const char* prompt, char** error) noexcept {
    *error = nullptr;
    try {
        std::lock_guard<std::mutex> lock(translator_mutex);
        g_interrupt.store(false, std::memory_order_release);
        if (!translator || translator->path() != path) {
            translator.reset();
            translator = std::make_unique<Translator>(path);
        }
        return ::strdup(translator->translate(prompt).c_str());
    } catch (const std::exception& failure) {
        *error = ::strdup(failure.what());
    } catch (...) {
        *error = ::strdup("混元本地翻译失败");
    }
    return nullptr;
}

extern "C" __attribute__((visibility("default"))) void plip_local_mt_free(char* value) noexcept {
    std::free(value);
}

extern "C" __attribute__((visibility("default"))) void plip_local_mt_unload() noexcept {
    g_interrupt.store(true, std::memory_order_release);
    std::lock_guard<std::mutex> lock(translator_mutex);
    translator.reset();
}
