CXX      := g++
CXXFLAGS := -std=c++17 -O2 -Wall -Wextra -Icpp

ifeq ($(OS),Windows_NT)
  EXE := .exe
else
  EXE :=
endif

VCD2PAWF_OBJ := cpp/vcd2pawf/vcd2pawf.o
PAWF2VCD_OBJ := cpp/pawf2vcd/pawf2vcd.o
ENGINE_OBJ   := cpp/pawf_engine/pawf_engine.o
TEST_OBJ     := tests/test_pawf_tools.o

VCD2PAWF_BIN := cpp/vcd2pawf/vcd2pawf$(EXE)
PAWF2VCD_BIN := cpp/pawf2vcd/pawf2vcd$(EXE)
ENGINE_BIN   := cpp/pawf_engine/pawf_engine$(EXE)
TEST_BIN     := tests/test_pawf_tools$(EXE)

.PHONY: all test clean

all: $(VCD2PAWF_BIN) $(PAWF2VCD_BIN) $(ENGINE_BIN)

$(VCD2PAWF_OBJ): cpp/vcd2pawf/vcd2pawf.cpp cpp/pawf_common.h
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(PAWF2VCD_OBJ): cpp/pawf2vcd/pawf2vcd.cpp cpp/pawf_common.h
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(TEST_OBJ): tests/test_pawf_tools.cpp cpp/pawf_common.h cpp/pawf_reader.h
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(VCD2PAWF_BIN): $(VCD2PAWF_OBJ)
	$(CXX) $(CXXFLAGS) $< -o $@

$(PAWF2VCD_BIN): $(PAWF2VCD_OBJ)
	$(CXX) $(CXXFLAGS) $< -o $@

$(TEST_BIN): $(TEST_OBJ)
	$(CXX) $(CXXFLAGS) $< -o $@

test: all $(TEST_BIN)
	$(TEST_BIN) $(VCD2PAWF_BIN) $(PAWF2VCD_BIN)

$(ENGINE_OBJ): cpp/pawf_engine/pawf_engine.cpp cpp/pawf_common.h cpp/pawf_reader.h
	$(CXX) $(CXXFLAGS) -c $< -o $@

$(ENGINE_BIN): $(ENGINE_OBJ)
	$(CXX) $(CXXFLAGS) $< -o $@

clean:
	rm -f $(VCD2PAWF_OBJ) $(PAWF2VCD_OBJ) $(ENGINE_OBJ) $(TEST_OBJ) $(VCD2PAWF_BIN) $(PAWF2VCD_BIN) $(ENGINE_BIN) $(TEST_BIN)
